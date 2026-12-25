import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { crc32 } from "node:zlib";
import type { TcpBridgeLike } from "../../../src/core/http/http-proxy";
import { classifyLocalServerLanScope, LocalServer } from "../../../src/core/local-service/local-server";
import { LocalService } from "../../../src/core/local-service/local-service";
import { decodeTztBody, encodeTztBody } from "../../../src/core/local-service/tzt-payload";
import { createTztCodec } from "../../../src/core/tcp/tzt-codec";
import type { LocalServerLogEntry, MockRule } from "../../../src/shared/contracts";

const codec = createTztCodec();
const NATIVE_LOG_FILTER_ACTIONS: readonly string[] = ["42004", "20250", "20251", "254"];

after(async () => {
  await codec.close?.();
});

interface Fixture {
  directory: string;
  configDirectory: string;
  encryptionDirectory: string;
  publicKey: string;
  encrypt: (value: string) => string;
}

interface CapturedRequest {
  target: { host: string; port: number };
  query: Record<string, string>;
}

async function waitFor<T>(predicate: () => T | undefined, timeoutMs = 1_000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = predicate();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting for local server state");
}

function request(port: number, method: string, target: string): Promise<{ statusCode?: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: target }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.once("end", () => resolve({ statusCode: response.statusCode, body: Buffer.concat(chunks) }));
    });
    req.once("error", reject);
    req.end();
  });
}

function connect(port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => resolve(socket));
    socket.once("error", reject);
  });
}

function waitForClose(socket: net.Socket): Promise<void> {
  if (socket.destroyed) return Promise.resolve();
  return new Promise((resolve) => socket.once("close", () => resolve()));
}

function readTztFrame(socket: net.Socket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 6) return;
      const frameLength = 6 + buffer.readUInt32LE(2);
      if (buffer.length < frameLength) return;
      socket.off("data", onData);
      socket.off("error", onError);
      resolve(buffer.subarray(0, frameLength));
    };
    const onError = (error: Error): void => {
      socket.off("data", onData);
      reject(error);
    };
    socket.on("data", onData);
    socket.once("error", onError);
  });
}

/** 从 DD07/E007 帧中解密 Body，供本地 Action=255 回包断言使用。 */
function decodeMobileTztFrame(frame: Buffer): Record<string, string> {
  const dataLength = frame.readUInt16LE(10);
  const bodyOffset = 18 + dataLength;
  const fields = decodeTztBody(frame.subarray(bodyOffset), "response");
  assert.ok(fields !== undefined);
  return fields.values;
}

function mobileTztFrame(options: {
  action: number;
  reqNo: string;
  data?: string;
  body?: Buffer;
  magic?: "DD07" | "E007";
  type?: number;
}): Buffer {
  const data = Buffer.from(options.data ?? `4774395456=${options.reqNo}=2=0.2.4507053312=818488010513.985`, "utf8");
  const body = options.body ?? encodeTztBody({ ReqTag: data.toString("utf8") }, "request");
  const metadata = Buffer.from("000069450000", "hex");
  const payloadLength = 6 + data.length + metadata.length + body.length;
  const frame = Buffer.alloc(6 + payloadLength);
  frame.writeUInt16LE(options.magic === "E007" ? 0x07e0 : 0x07dd, 0);
  frame.writeUInt32LE(payloadLength, 2);
  frame.writeUInt16LE(options.action, 6);
  frame.writeUInt16LE(options.type ?? 2, 8);
  frame.writeUInt16LE(data.length, 10);
  data.copy(frame, 12);
  metadata.copy(frame, 12 + data.length);
  body.copy(frame, 18 + data.length);
  return frame;
}

/** 解码 DD07/E007 请求 Body，测试上游据此生成与请求一一对应的应答。 */
function decodeMobileTztRequest(frame: Buffer): Record<string, string> {
  const dataLength = frame.readUInt16LE(10);
  const fields = decodeTztBody(frame.subarray(18 + dataLength), "request");
  assert.ok(fields !== undefined);
  return fields.values;
}

/** 构造无 Reqno 的移动端业务应答，用于验证 Action 兜底与不同 Action 隔离。 */
function mobileResponseFrame(options: {
  action: number;
  values: Record<string, string>;
  data?: string;
  magic?: "DD07" | "E007";
}): Buffer {
  return mobileTztFrame({
    action: options.action,
    reqNo: "",
    data: options.data ?? "response",
    body: encodeTztBody(options.values, "response"),
    ...(options.magic === undefined ? {} : { magic: options.magic }),
  });
}

/** 测试上游按 TCP 帧头长度收集指定数量的完整 TZT 帧。 */
function readTztFrames(socket: net.Socket, expectedCount: number): Promise<Buffer[]> {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    const frames: Buffer[] = [];
    function onData(chunk: Buffer): void {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 6) {
        const frameLength = 6 + buffered.readUInt32LE(2);
        if (buffered.length < frameLength) return;
        frames.push(Buffer.from(buffered.subarray(0, frameLength)));
        buffered = buffered.subarray(frameLength);
        if (frames.length === expectedCount) {
          socket.off("data", onData);
          socket.off("error", onError);
          resolve(frames);
          return;
        }
      }
    }
    function onError(error: Error): void {
      socket.off("data", onData);
      reject(error);
    }
    socket.on("data", onData);
    socket.once("error", onError);
  });
}

/** 统一读取本地服务器日志中的 JSON 字段。 */
function logJson(entry: LocalServerLogEntry): Record<string, unknown> {
  return JSON.parse(entry.json ?? "{}") as Record<string, unknown>;
}

async function createFixture(directory: string): Promise<Fixture> {
  const pair = crypto.generateKeyPairSync("rsa", {
    modulusLength: 1024,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const publicKey = String(pair.publicKey);
  const privateKey = String(pair.privateKey);
  const jwk = crypto.createPublicKey(publicKey).export({ format: "jwk" }) as { n?: string };
  assert.ok(jwk.n);
  const modulus = Buffer.from(jwk.n, "base64url").toString("hex").toUpperCase();
  const configDirectory = path.join(directory, "config");
  const encryptionDirectory = path.join(directory, "hscomm32");
  const opensslDirectory = path.join(encryptionDirectory, "openssl");
  const downloadDirectory = path.join(encryptionDirectory, "DownLoad");
  await mkdir(configDirectory, { recursive: true });
  await mkdir(opensslDirectory, { recursive: true });
  await mkdir(downloadDirectory, { recursive: true });
  await writeFile(path.join(opensslDirectory, "public01.txt"), `Modulus=${modulus}\n`, "utf8");
  await writeFile(path.join(opensslDirectory, "private01.pem"), privateKey, "utf8");
  await writeFile(path.join(configDirectory, "H5JY.ini"), "[Modulus]\n01=openssl/public01.txt\n[PrivateKey]\n01=openssl/private01.pem\n", "utf8");
  await writeFile(path.join(configDirectory, "PSWCode.ini"), "[system]\nAction=41092\n", "utf8");
  return {
    directory,
    configDirectory,
    encryptionDirectory,
    publicKey,
    encrypt: (value) => crypto.publicEncrypt(
      { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(value, "utf8"),
    ).toString("hex").toUpperCase(),
  };
}

test("local server serves download bytes, handles local actions, and forwards decrypted passwords", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-"));
  let server: LocalServer | undefined;
  try {
    const fixture = await createFixture(directory);
    const staticBytes = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xff]);
    await writeFile(path.join(fixture.encryptionDirectory, "DownLoad", "app.js.d"), staticBytes);

    const captured: CapturedRequest[] = [];
    const bridge: TcpBridgeLike = {
      request: async (target, query) => {
        captured.push({ target, query });
        return { ErrorNo: "0", Forwarded: "1" };
      },
    };
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: "123.103.83.98:7777" },
      { configDirectory: fixture.configDirectory },
    );
    server = new LocalServer({
      localService,
      bindHost: "127.0.0.1",
      port: 0,
      tcpBridge: bridge,
    });

    const started = await server.start();
    assert.equal(started.state, "running");
    assert.ok(started.port > 0);
    assert.equal(started.projectPath, fixture.encryptionDirectory);

    const staticResponse = await request(started.port, "GET", "/DownLoad/app.js.d");
    assert.equal(staticResponse.statusCode, 200);
    assert.deepEqual(staticResponse.body, staticBytes);

    const modulusResponse = await request(started.port, "POST", "/reqxml?Action=40141");
    assert.equal(modulusResponse.statusCode, 200);
    const modulusBody = JSON.parse(modulusResponse.body.toString("utf8")) as Record<string, unknown>;
    assert.equal(modulusBody.ErrorNo, "0");
    assert.equal(modulusBody.Modulus_id, "01");
    assert.equal(captured.length, 0);

    const encrypted = fixture.encrypt("s3cret");
    const forwarded = await request(started.port, "POST", `/reqxml?Action=40143&Modulus_id=01&5=${encrypted}`);
    assert.equal(forwarded.statusCode, 200);
    assert.deepEqual(JSON.parse(forwarded.body.toString("utf8")), { ERRORNO: "0", FORWARDED: "1" });
    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0]?.target, { host: "123.103.83.98", port: 7777 });
    assert.equal(captured[0]?.query.Action, "44050");
    assert.equal(captured[0]?.query["5"], "s3cret");

    for (const action of NATIVE_LOG_FILTER_ACTIONS) {
      const response = await request(started.port, "POST", `/reqxml?Action=${action}`);
      assert.equal(response.statusCode, 200);
    }

    const logged = server.status();
    assert.ok(logged.logs.some((entry) => entry.kind === "request" && entry.requestPath === "/DownLoad/app.js.d" && entry.statusCode === 200));
    assert.ok(logged.logs.every((entry) => entry.kind === "request"));
    assert.equal(logged.logs.some((entry) => entry.action !== undefined && NATIVE_LOG_FILTER_ACTIONS.includes(entry.action)), false);
    assert.equal(server.clearLogs().logs.length, 0);

    const stopped = await server.stop();
    assert.equal(stopped.state, "stopped");
    await assert.rejects(request(started.port, "GET", "/DownLoad/app.js.d"));
  } finally {
    await server?.stop().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

/**
 * 覆盖本地服务器 Mock 的关键行为：启动时注入规则直接应答且不访问上游，
 * 运行中更新规则立即生效，未命中的请求仍按原路由继续转发。
 */
test("local server answers matching HTTP requests from mock rules and applies runtime updates", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-mock-"));
  let server: LocalServer | undefined;
  try {
    const fixture = await createFixture(directory);
    const captured: CapturedRequest[] = [];
    const bridge: TcpBridgeLike = {
      request: async (target, query) => {
        captured.push({ target, query });
        return { ErrorNo: "0", Forwarded: "1" };
      },
    };
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: "123.103.83.98:7777" },
      { configDirectory: fixture.configDirectory },
    );
    const mockRule: MockRule = {
      id: "local-mock",
      name: "本地 Mock",
      enabled: true,
      method: "POST",
      match: "/reqxml",
      reqxmlAction: "44050",
      status: 201,
      delayMs: 0,
      headers: { "content-type": "application/json" },
      body: "{\"ErrorNo\":\"0\",\"Mock\":\"v1\"}",
      responseAlternatives: [
        { id: "v1", name: "版本一", body: "{\"ErrorNo\":\"0\",\"Mock\":\"v1\"}" },
        { id: "v2", name: "版本二", body: "{\"ErrorNo\":\"0\",\"Mock\":\"v2\"}" },
      ],
      activeResponseAlternativeId: "v1",
    };
    server = new LocalServer({
      localService,
      bindHost: "127.0.0.1",
      port: 0,
      tcpBridge: bridge,
      mockRules: [mockRule],
    });

    const started = await server.start();
    assert.equal(started.state, "running");

    const mocked = await request(started.port, "POST", "/reqxml?Action=44050");
    assert.equal(mocked.statusCode, 201);
    assert.deepEqual(JSON.parse(mocked.body.toString("utf8")), { ErrorNo: "0", Mock: "v1" });
    assert.equal(captured.length, 0);

    const mockLog = server.status().logs.find((entry) => entry.kind === "request" && entry.mock === true);
    assert.equal(mockLog?.mockRuleName, "本地 Mock");
    assert.equal(mockLog?.mockRuleId, "local-mock");
    assert.match(mockLog?.requestParams ?? "", /^POST \/reqxml\?Action=44050/);
    assert.deepEqual(JSON.parse(mockLog?.responseData ?? "{}"), { ErrorNo: "0", Mock: "v1" });
    assert.equal((JSON.parse(mockLog?.json ?? "{}") as Record<string, unknown>).mock, true);

    server.setMockRules([{
      ...mockRule,
      id: "local-mock-v2",
      status: 202,
      body: "{\"ErrorNo\":\"0\",\"Mock\":\"v2\"}",
      activeResponseAlternativeId: "v2",
    }]);
    const updated = await request(started.port, "POST", "/reqxml?Action=44050");
    assert.equal(updated.statusCode, 202);
    assert.deepEqual(JSON.parse(updated.body.toString("utf8")), { ErrorNo: "0", Mock: "v2" });
    assert.equal(captured.length, 0);

    const forwarded = await request(started.port, "POST", "/reqxml?Action=44051");
    assert.equal(forwarded.statusCode, 200);
    assert.deepEqual(JSON.parse(forwarded.body.toString("utf8")), { ERRORNO: "0", FORWARDED: "1" });
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.query.Action, "44051");
  } finally {
    await server?.stop().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

/**
 * 手机业务请求走 DD07/E007 或 B707 二进制帧，而不是 HTTP；
 * Mock 必须在这条链路上直接应答，且帧头 Action 应覆盖 Body 中伪造的 Action。
 */
test("local server answers TZT business frames from mock rules without upstream forwarding", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-tzt-mock-"));
  const received: Buffer[] = [];
  const upstream = net.createServer((socket) => {
    socket.on("data", (chunk: Buffer) => received.push(chunk));
    socket.on("error", () => undefined);
  });
  try {
    const fixture = await createFixture(directory);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const czjcData = JSON.stringify({ code: "000000", count: "1" });
    const mockRule: MockRule = {
      id: "tzt-mock",
      name: "TZT Mock 57969",
      enabled: true,
      method: "POST",
      match: "/reqxml",
      reqxmlAction: "57969",
      status: 200,
      delayMs: 0,
      headers: {},
      body: JSON.stringify({ ACTION: "57969", ERRORNO: "1", ERRORMESSAGE: "操作成功", CZJCNEWDATA: czjcData }),
    };
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0, mockRules: [mockRule] });
    try {
      const started = await server.start();
      const socket = await connect(started.port);

      const mobileRequest = mobileTztFrame({
        action: 57969,
        reqNo: "9",
        body: encodeTztBody({
          ReqTag: "4774395456=9=2=0.2.4507053312=818488010513.985",
          Action: "9999",
          ServiceId: "esb.wwygt.zhgl.khmmczjcnew",
        }, "request"),
      });
      const mobileResponsePromise = readTztFrame(socket);
      socket.write(mobileRequest);
      const mobileFields = decodeMobileTztFrame(await mobileResponsePromise);
      assert.equal(mobileFields.Action, "57969");
      assert.equal(mobileFields.Reqno, "9");
      assert.equal(mobileFields.ErrorNo, "1");
      assert.equal(mobileFields.ErrorMessage, "操作成功");
      assert.equal(mobileFields.CZJCNEWDATA, czjcData);
      assert.equal("ACTION" in mobileFields, false);

      const mockLog = await waitFor(() => server.status().logs.find((entry) =>
        entry.kind === "request" && entry.mock === true && entry.responseData !== undefined), 5_000);
      assert.equal(mockLog.mockRuleId, "tzt-mock");
      assert.match(mockLog.message, /Action=57969/);
      assert.match(mockLog.requestParams ?? "", /ServiceId=esb\.wwygt\.zhgl\.khmmczjcnew/);
      const mockLogJson = JSON.parse(mockLog.json ?? "{}") as Record<string, unknown>;
      assert.equal(mockLogJson.mock, true);
      assert.equal((mockLogJson.response as Record<string, unknown>).ErrorNo, "1");

      server.setMockRules([{
        ...mockRule,
        id: "tzt-mock-v2",
        name: "TZT Mock 57969 v2",
        body: JSON.stringify({ ACTION: "57969", ERRORNO: "2", ERRORMESSAGE: "备选应答" }),
      }]);
      const b707Request = Buffer.from(await codec.encode({ Action: "57969", Reqno: "11", ServiceId: "esb.wwygt.zhgl.khmmczjcnew" }, 11));
      const b707ResponsePromise = readTztFrame(socket);
      socket.write(b707Request);
      const b707Response = await b707ResponsePromise;
      assert.equal(b707Response.subarray(0, 2).toString("hex"), "b707");
      const b707Fields = await codec.decode(b707Response);
      assert.equal(b707Fields.Action, "57969");
      assert.equal(b707Fields.Reqno, "11");
      assert.equal(b707Fields.ErrorNo, "2");
      assert.equal(b707Fields.ErrorMessage, "备选应答");

      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(received.length, 0);
      socket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server aggregates reconnects and concurrent sockets by device IP", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-connections-"));
  try {
    const fixture = await createFixture(directory);
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: "127.0.0.1:7777" },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });
    try {
      const started = await server.start();
      const naturalSocket = await connect(started.port);
      const naturalConnection = await waitFor(() => server.status().connections.find((entry) => entry.state === "connecting"));
      naturalSocket.destroy();
      const closedConnection = await waitFor(() => {
        const entry = server.status().connections.find((candidate) => candidate.id === naturalConnection.id);
        return entry?.state === "closed" ? entry : undefined;
      });
      assert.ok(closedConnection.durationMs >= 0);
      const frozenDuration = closedConnection.durationMs;
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(server.status().connections.find((entry) => entry.id === naturalConnection.id)?.durationMs, frozenDuration);

      const firstConcurrent = await connect(started.port);
      const secondConcurrent = await connect(started.port);
      const concurrentConnection = await waitFor(() => {
        const connection = server.status().connections[0];
        return connection?.state === "connecting" ? connection : undefined;
      });
      assert.equal(concurrentConnection.id, naturalConnection.id);
      assert.equal(server.status().connections.length, 1);

      firstConcurrent.destroy();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.notEqual(server.status().connections[0]?.state, "closed");

      const disconnected = server.disconnectConnection(concurrentConnection.id);
      assert.equal(disconnected.connections[0]?.state, "closed");
      await waitForClose(secondConcurrent);

      const reconnectedSocket = await connect(started.port);
      const reconnected = await waitFor(() => {
        const connection = server.status().connections[0];
        return connection?.state === "connecting" ? connection : undefined;
      });
      assert.equal(reconnected.id, naturalConnection.id);
      assert.equal(server.status().connections.length, 1);
      reconnectedSocket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server reports disabled and missing-directory errors without listening", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-errors-"));
  try {
    const fixture = await createFixture(directory);
    const disabledService = new LocalService(
      { enabled: false, encryptionDirectory: fixture.encryptionDirectory, routeAddress: "123.103.83.98:7777" },
      { configDirectory: fixture.configDirectory },
    );
    const disabledServer = new LocalServer({ localService: disabledService, bindHost: "127.0.0.1", port: 0 });
    const disabled = await disabledServer.start();
    assert.equal(disabled.state, "error");
    assert.match(disabled.error ?? "", /启用/);

    const missingService = new LocalService(
      { enabled: true, encryptionDirectory: "", routeAddress: "123.103.83.98:7777" },
      { configDirectory: fixture.configDirectory },
    );
    const missingServer = new LocalServer({ localService: missingService, bindHost: "127.0.0.1", port: 0 });
    const missing = await missingServer.start();
    assert.equal(missing.state, "error");
    assert.match(missing.error ?? "", /加密目录/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server uses the hscomm32 root when the encryption directory is the download subdirectory", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-download-"));
  try {
    const fixture = await createFixture(directory);
    const downloadDirectory = path.join(fixture.encryptionDirectory, "download");
    const staticBytes = Buffer.from("download-static", "utf8");
    await mkdir(downloadDirectory, { recursive: true });
    await writeFile(path.join(downloadDirectory, "app.js.d"), staticBytes);
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: downloadDirectory, routeAddress: "123.103.83.98:7777" },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });

    const started = await server.start();
    assert.equal(started.state, "running");
    assert.equal(started.projectPath, fixture.encryptionDirectory);
    const staticResponse = await request(started.port, "GET", "/DownLoad/app.js.d");
    assert.equal(staticResponse.statusCode, 200);
    assert.deepEqual(staticResponse.body, staticBytes);
    const modulusResponse = await request(started.port, "POST", "/reqxml?Action=40141");
    assert.equal(modulusResponse.statusCode, 200);
    assert.equal(JSON.parse(modulusResponse.body.toString("utf8")).ErrorNo, "0");
    await server.stop();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server decrypts real DD07 request bodies and keeps the header Action authoritative", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-tzt-"));
  const received: Buffer[] = [];
  const upstream = net.createServer((socket) => {
    socket.on("data", (chunk: Buffer) => received.push(chunk));
    socket.on("error", () => undefined);
  });
  try {
    const first = mobileTztFrame({
      action: 49000,
      reqNo: "3",
      body: encodeTztBody({
        ReqTag: "4774395456=3=2=0.2.4507053312=818488010513.985",
        Command: "payload",
        Action: "9999",
      }, "request"),
    });
    const second = mobileTztFrame({ action: 49001, reqNo: "4" });
    const third = mobileTztFrame({ action: 49002, reqNo: "5" });
    const fixture = await createFixture(directory);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });
    try {
      const started = await server.start();
      assert.equal(started.state, "running");
      const socket = await connect(started.port);
      const split = Math.floor(first.length / 2);
      socket.write(first.subarray(0, split));
      await new Promise((resolve) => setTimeout(resolve, 20));
      socket.write(first.subarray(split));
      const firstLog = await waitFor(() => server.status().logs.find((entry) => entry.kind === "request" && entry.protocol === "tcp"), 5_000);
      const firstJson = JSON.parse(firstLog.json ?? "{}") as Record<string, unknown>;
      assert.match(firstLog.message, /TZT 请求 · Action=49000 · Reqno=3/);
      assert.equal(firstJson.Action, "49000");
      assert.equal(firstJson.Reqno, "3");
      assert.deepEqual(firstJson.request, {
        Action: "49000",
        Reqno: "3",
        ReqTag: "4774395456=3=2=0.2.4507053312=818488010513.985",
        Command: "payload",
      });
      assert.equal("frame" in firstJson, false);
      assert.equal("Data" in firstJson, false);
      assert.equal(JSON.stringify(firstJson).includes("9999"), false);
      assert.equal("frameHex" in firstJson, false);
      assert.equal("framePreview" in firstJson, false);
      assert.equal("body" in firstJson, false);

      socket.write(Buffer.concat([second, third]));
      const logs = await waitFor(() => {
        const entries = server.status().logs.filter((entry) => entry.kind === "request" && entry.protocol === "tcp");
        return entries.length >= 3 ? entries : undefined;
      }, 5_000);
      assert.equal(logs.length, 3);
      assert.match(logs[1]?.message ?? "", /Action=49001 · Reqno=4/);
      assert.match(logs[2]?.message ?? "", /Action=49002 · Reqno=5/);
      assert.equal(Buffer.concat(received).equals(Buffer.concat([first, second, third])), true);
      socket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server merges matched TZT responses into requests and keeps unmatched responses", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-tzt-response-"));
  const request = mobileTztFrame({
    action: 49000,
    reqNo: "6",
    body: encodeTztBody({
      ReqTag: "4774395456=6=2=0.2.4507053312=818488010513.985",
      foo: "bar",
    }, "request"),
  });
  const matchedResponse = mobileTztFrame({
    action: 49000,
    reqNo: "6",
    data: "4774395456=6=2=0.2.4507053312=818488010513.985",
    body: encodeTztBody({ Action: "49000", Reqno: "6", ErrorNo: "0", Grid: "a|b" }, "response"),
  });
  const unmatchedResponse = mobileTztFrame({
    action: 49000,
    reqNo: "999",
    data: "4774395456=999=2=0.2.4507053312=818488010513.985",
    body: encodeTztBody({ Action: "49000", Reqno: "999", ErrorNo: "0", Grid: "c|d" }, "response"),
  });
  const fileDownloadResponse = mobileTztFrame({
    action: 255,
    reqNo: "1000",
    data: "4774395456=1000=2=0.2.4507053312=818488010513.985",
    body: encodeTztBody({ Action: "255", Reqno: "1000", ErrorNo: "0", BinData: "aGVsbG8=" }, "response"),
  });
  const nativeResponses = NATIVE_LOG_FILTER_ACTIONS.map((action, index) => mobileTztFrame({
    action: Number(action),
    reqNo: String(1001 + index),
    body: encodeTztBody({ Action: action, Reqno: String(1001 + index), ErrorNo: "0" }, "response"),
  }));
  const upstream = net.createServer((socket) => {
    let replied = false;
    socket.on("data", () => {
      if (replied) return;
      replied = true;
      socket.write(Buffer.concat([matchedResponse, unmatchedResponse, fileDownloadResponse, ...nativeResponses]));
    });
    socket.on("error", () => undefined);
  });
  try {
    const fixture = await createFixture(directory);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });
    try {
      const started = await server.start();
      const socket = await connect(started.port);
      socket.write(request);
      const logs = await waitFor(() => {
        const requests = server.status().logs.filter((entry) => entry.kind === "request" && entry.protocol === "tcp");
        const responses = server.status().logs.filter((entry) => entry.kind === "response" && entry.protocol === "tcp");
        return requests.length >= 1 && requests[0]?.responseData !== undefined && responses.length >= 1 ? { requests, responses } : undefined;
      }, 5_000);
      assert.equal(logs.requests.length, 1);
      assert.equal(logs.responses.length, 1);

      const matchedRequest = logs.requests[0];
      assert.ok(matchedRequest !== undefined);
      assert.match(matchedRequest.message, /TZT 请求 · Action=49000 · Reqno=6/);
      assert.match(matchedRequest.requestParams ?? "", /^POST \/tzt\n\n/);
      assert.match(matchedRequest.requestParams ?? "", /Action=49000/);
      assert.deepEqual(JSON.parse(matchedRequest.responseData ?? "{}"), { Action: "49000", Reqno: "6", ErrorNo: "0", Grid: "a|b" });
      const requestJson = JSON.parse(matchedRequest.json ?? "{}") as Record<string, unknown>;
      assert.equal(requestJson.type, "exchange");
      assert.equal(requestJson.Action, "49000");
      assert.equal(requestJson.ErrorNo, "0");
      assert.deepEqual(requestJson.request, {
        Action: "49000",
        Reqno: "6",
        ReqTag: "4774395456=6=2=0.2.4507053312=818488010513.985",
        foo: "bar",
      });
      assert.deepEqual(requestJson.response, { Action: "49000", Reqno: "6", ErrorNo: "0", Grid: "a|b" });
      assert.equal(typeof requestJson.durationMs, "number");

      const unmatchedLog = logs.responses.find((entry) => (JSON.parse(entry.json ?? "{}") as Record<string, unknown>).Reqno === "999");
      assert.ok(unmatchedLog !== undefined);
      assert.deepEqual(JSON.parse(unmatchedLog.responseData ?? "{}"), { Action: "49000", Reqno: "999", ErrorNo: "0", Grid: "c|d" });
      const unmatchedJson = JSON.parse(unmatchedLog.json ?? "{}") as Record<string, unknown>;
      assert.equal(unmatchedJson.durationMs, undefined);
      assert.equal("request" in unmatchedJson, false);
      assert.deepEqual(unmatchedJson.response, { Action: "49000", Reqno: "999", ErrorNo: "0", Grid: "c|d" });
      assert.equal(logs.responses.some((entry) => (JSON.parse(entry.json ?? "{}") as Record<string, unknown>).Action === "255"), false);
      assert.equal(server.status().logs.some((entry) => entry.action !== undefined && NATIVE_LOG_FILTER_ACTIONS.includes(entry.action)), false);
      socket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server merges fast B707 responses after asynchronous request decoding", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-tzt-b707-fast-response-"));
  const received: Buffer[] = [];
  const delayedCodec = {
    ...codec,
    decode: async (frame: Uint8Array) => {
      const decoded = await codec.decode(frame);
      if (decoded.Action === "49010" && decoded.ErrorNo === undefined) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      return decoded;
    },
  };
  const upstream = net.createServer((socket) => {
    socket.on("error", () => undefined);
    void (async () => {
      try {
        const [requestFrame] = await readTztFrames(socket, 1);
        assert.ok(requestFrame);
        received.push(requestFrame);
        const response = Buffer.from(await codec.encode({
          Action: "49010",
          Reqno: "31",
          ErrorNo: "0",
          Result: "fast",
        }, 31));
        socket.write(response);
      } catch {
        // 测试断言失败时连接会被关闭，由日志等待超时给出明确失败。
      }
    })();
  });
  try {
    const fixture = await createFixture(directory);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({
      localService,
      bindHost: "127.0.0.1",
      port: 0,
      tztCodec: delayedCodec,
    });
    try {
      const started = await server.start();
      const socket = await connect(started.port);
      const request = Buffer.from(await codec.encode({ Action: "49010", Reqno: "31", foo: "bar" }, 31));
      const responsePromise = readTztFrame(socket);
      socket.write(request);
      const response = await responsePromise;
      const responseFields = await codec.decode(response);
      assert.equal(responseFields.ErrorNo, "0");
      assert.equal(responseFields.Result, "fast");

      const logs = await waitFor(() => {
        const entries = server.status().logs.filter((entry) => entry.protocol === "tcp");
        return entries.length === 1 && entries[0]?.responseData !== undefined ? entries : undefined;
      }, 5_000);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const finalLogs = server.status().logs.filter((entry) => entry.protocol === "tcp");
      assert.equal(finalLogs.length, 1);
      assert.equal(finalLogs[0]?.kind, "request");
      assert.ok(finalLogs[0]);
      assert.equal(logs.length, 1);
      const json = logJson(finalLogs[0]);
      assert.equal(json.type, "exchange");
      assert.equal(json.Action, "49010");
      assert.equal(json.Reqno, "31");
      assert.equal((json.request as Record<string, unknown>).foo, "bar");
      assert.equal((json.response as Record<string, unknown>).Result, "fast");
      assert.equal(finalLogs.some((entry) => entry.kind === "response"), false);
      assert.equal(received.length, 1);
      socket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server normalizes a full ReqTag response Reqno before merging", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-tzt-full-reqtag-"));
  const fullReqTag = "4774395456=41=2=0.2.4507053312=818488010513.985";
  const request = mobileTztFrame({
    action: 49011,
    reqNo: "41",
    data: fullReqTag,
    body: encodeTztBody({ ReqTag: fullReqTag, foo: "bar" }, "request"),
  });
  const reply = mobileTztFrame({
    action: 49011,
    reqNo: "41",
    data: fullReqTag,
    body: encodeTztBody({
      Action: "49011",
      Reqno: fullReqTag,
      ErrorNo: "0",
      Grid: "full-reqtag",
    }, "response"),
  });
  const upstream = net.createServer((socket) => {
    socket.on("error", () => undefined);
    void readTztFrames(socket, 1).then(() => {
      socket.write(reply);
    }).catch(() => undefined);
  });
  try {
    const fixture = await createFixture(directory);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });
    try {
      const started = await server.start();
      const socket = await connect(started.port);
      const responsePromise = readTztFrame(socket);
      socket.write(request);
      await responsePromise;

      const logs = await waitFor(() => {
        const entries = server.status().logs.filter((entry) => entry.protocol === "tcp");
        return entries.length === 1 && entries[0]?.responseData !== undefined ? entries : undefined;
      }, 5_000);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(server.status().logs.filter((entry) => entry.protocol === "tcp").length, 1);
      const log = logs[0];
      assert.ok(log);
      assert.match(log.message, /TZT 请求 · Action=49011 · Reqno=41/);
      const json = logJson(log);
      assert.equal(json.type, "exchange");
      assert.equal(json.Reqno, "41");
      assert.equal((json.request as Record<string, unknown>).Reqno, "41");
      assert.equal((json.response as Record<string, unknown>).Reqno, fullReqTag);
      assert.equal(JSON.parse(log.responseData ?? "{}").Reqno, fullReqTag);
      socket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server matches B707 responses by HandleSerialNo when Reqno is absent", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-tzt-b707-serial-"));
  const request = Buffer.from(await codec.encode({ Action: "49012", foo: "serial" }, 77));
  const reply = Buffer.from(await codec.encode({
    Action: "49012",
    ErrorNo: "0",
    Result: "by-serial",
  }, 77));
  const upstream = net.createServer((socket) => {
    socket.on("error", () => undefined);
    void readTztFrames(socket, 1).then(() => {
      socket.write(reply);
    }).catch(() => undefined);
  });
  try {
    const fixture = await createFixture(directory);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });
    try {
      const started = await server.start();
      const socket = await connect(started.port);
      const responsePromise = readTztFrame(socket);
      socket.write(request);
      await responsePromise;

      const logs = await waitFor(() => {
        const entries = server.status().logs.filter((entry) => entry.protocol === "tcp");
        return entries.length === 1 && entries[0]?.responseData !== undefined ? entries : undefined;
      }, 5_000);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(server.status().logs.filter((entry) => entry.protocol === "tcp").length, 1);
      const log = logs[0];
      assert.ok(log);
      assert.equal(log.kind, "request");
      const json = logJson(log);
      assert.equal(json.type, "exchange");
      assert.equal(json.Action, "49012");
      assert.equal(json.Reqno, "77");
      assert.equal((json.request as Record<string, unknown>).foo, "serial");
      assert.equal((json.request as Record<string, unknown>).HandleSerialNo, "77");
      assert.equal((json.response as Record<string, unknown>).Result, "by-serial");
      socket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server pairs same-Action TZT replies FIFO without Reqno and isolates other Actions", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-tzt-action-fifo-"));
  const requests = [
    mobileTztFrame({
      action: 49013,
      reqNo: "",
      data: "request-no-reqno",
      body: encodeTztBody({ Action: "49013", foo: "first" }, "request"),
    }),
    mobileTztFrame({
      action: 49013,
      reqNo: "",
      data: "request-no-reqno",
      body: encodeTztBody({ Action: "49013", foo: "second" }, "request"),
    }),
    mobileTztFrame({
      action: 49014,
      reqNo: "",
      data: "request-no-reqno",
      body: encodeTztBody({ Action: "49014", foo: "third" }, "request"),
    }),
  ];
  const unmatchedReply = mobileResponseFrame({
    action: 49099,
    values: { Action: "49099", ErrorNo: "0", Grid: "unmatched" },
  });
  const replies = [
    mobileResponseFrame({ action: 49013, values: { Action: "49013", ErrorNo: "0", Grid: "first-reply" } }),
    mobileResponseFrame({ action: 49013, values: { Action: "49013", ErrorNo: "0", Grid: "second-reply" } }),
    mobileResponseFrame({ action: 49014, values: { Action: "49014", ErrorNo: "0", Grid: "third-reply" } }),
  ];
  const upstream = net.createServer((socket) => {
    socket.on("error", () => undefined);
    void readTztFrames(socket, requests.length).then(() => {
      socket.write(Buffer.concat([unmatchedReply, ...replies]));
    }).catch(() => undefined);
  });
  try {
    const fixture = await createFixture(directory);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });
    try {
      const started = await server.start();
      const socket = await connect(started.port);
      socket.write(Buffer.concat(requests));

      const state = await waitFor(() => {
        const requestLogs = server.status().logs.filter((entry) => entry.kind === "request" && entry.protocol === "tcp");
        const responseLogs = server.status().logs.filter((entry) => entry.kind === "response" && entry.protocol === "tcp");
        return requestLogs.length === 3
          && requestLogs.every((entry) => entry.responseData !== undefined)
          && responseLogs.length === 1
          ? { requestLogs, responseLogs }
          : undefined;
      }, 5_000);
      assert.deepEqual(
        state.requestLogs.map((entry) => JSON.parse(entry.responseData ?? "{}").Grid),
        ["first-reply", "second-reply", "third-reply"],
      );
      assert.equal(state.requestLogs.every((entry) => logJson(entry).type === "exchange"), true);
      assert.equal(logJson(state.responseLogs[0] as LocalServerLogEntry).Action, "49099");
      assert.equal(JSON.parse(state.responseLogs[0]?.responseData ?? "{}").Grid, "unmatched");
      socket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server keeps pending requests when a reply carries an unknown Reqno", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-tzt-unknown-reqno-"));
  const request = mobileTztFrame({
    action: 49015,
    reqNo: "",
    data: "request-no-reqno",
    body: encodeTztBody({ Action: "49015", foo: "pending" }, "request"),
  });
  const wrongReply = mobileResponseFrame({
    action: 49015,
    values: { Action: "49015", Reqno: "999", ErrorNo: "0", Grid: "wrong" },
  });
  const correctReply = mobileResponseFrame({
    action: 49015,
    values: { Action: "49015", ErrorNo: "0", Grid: "right" },
  });
  const upstream = net.createServer((socket) => {
    socket.on("error", () => undefined);
    void readTztFrames(socket, 1).then(() => {
      socket.write(Buffer.concat([wrongReply, correctReply]));
    }).catch(() => undefined);
  });
  try {
    const fixture = await createFixture(directory);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });
    try {
      const started = await server.start();
      const socket = await connect(started.port);
      socket.write(request);

      const state = await waitFor(() => {
        const requestLogs = server.status().logs.filter((entry) => entry.kind === "request" && entry.protocol === "tcp");
        const responseLogs = server.status().logs.filter((entry) => entry.kind === "response" && entry.protocol === "tcp");
        return requestLogs.length === 1
          && requestLogs[0]?.responseData !== undefined
          && responseLogs.length === 1
          ? { requestLog: requestLogs[0], responseLog: responseLogs[0] }
          : undefined;
      }, 5_000);
      assert.equal(JSON.parse(state.requestLog.responseData ?? "{}").Grid, "right");
      assert.equal(logJson(state.requestLog).type, "exchange");
      assert.equal(logJson(state.responseLog).Reqno, "999");
      assert.equal(JSON.parse(state.responseLog.responseData ?? "{}").Grid, "wrong");
      assert.equal(server.status().logs.length, 2);
      socket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server consumes duplicate Reqno requests in FIFO order", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-tzt-duplicate-reqno-"));
  const requests = [
    mobileTztFrame({
      action: 49016,
      reqNo: "50",
      body: encodeTztBody({ Action: "49016", Reqno: "50", foo: "first" }, "request"),
    }),
    mobileTztFrame({
      action: 49016,
      reqNo: "50",
      body: encodeTztBody({ Action: "49016", Reqno: "50", foo: "second" }, "request"),
    }),
  ];
  const replies = [
    mobileResponseFrame({
      action: 49016,
      values: { Action: "49016", Reqno: "50", ErrorNo: "0", Grid: "first-reply" },
    }),
    mobileResponseFrame({
      action: 49016,
      values: { Action: "49016", Reqno: "50", ErrorNo: "0", Grid: "second-reply" },
    }),
  ];
  const upstream = net.createServer((socket) => {
    socket.on("error", () => undefined);
    void readTztFrames(socket, requests.length).then(() => {
      socket.write(Buffer.concat(replies));
    }).catch(() => undefined);
  });
  try {
    const fixture = await createFixture(directory);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });
    try {
      const started = await server.start();
      const socket = await connect(started.port);
      socket.write(Buffer.concat(requests));

      const requestLogs = await waitFor(() => {
        const entries = server.status().logs.filter((entry) => entry.kind === "request" && entry.protocol === "tcp");
        return entries.length === 2 && entries.every((entry) => entry.responseData !== undefined) ? entries : undefined;
      }, 5_000);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.deepEqual(
        requestLogs.map((entry) => JSON.parse(entry.responseData ?? "{}").Grid),
        ["first-reply", "second-reply"],
      );
      assert.equal(requestLogs.every((entry) => logJson(entry).type === "exchange"), true);
      assert.equal(server.status().logs.filter((entry) => entry.kind === "response" && entry.protocol === "tcp").length, 0);
      socket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server isolates pending TZT requests across concurrent sockets from the same IP", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-tzt-socket-isolation-"));
  const upstream = net.createServer((socket) => {
    socket.on("error", () => undefined);
    void (async () => {
      try {
        const [requestFrame] = await readTztFrames(socket, 1);
        assert.ok(requestFrame);
        const fields = decodeMobileTztRequest(requestFrame);
        const label = fields.foo ?? "unknown";
        if (label === "one") await new Promise((resolve) => setTimeout(resolve, 60));
        socket.write(mobileResponseFrame({
          action: 49017,
          values: { Action: "49017", ErrorNo: "0", Grid: `reply-${label}` },
        }));
      } catch {
        // 连接关闭时忽略，日志断言会验证最终配对结果。
      }
    })();
  });
  try {
    const fixture = await createFixture(directory);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });
    try {
      const started = await server.start();
      const firstSocket = await connect(started.port);
      const secondSocket = await connect(started.port);
      firstSocket.write(mobileTztFrame({
        action: 49017,
        reqNo: "",
        data: "request-no-reqno",
        body: encodeTztBody({ Action: "49017", foo: "one" }, "request"),
      }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      secondSocket.write(mobileTztFrame({
        action: 49017,
        reqNo: "",
        data: "request-no-reqno",
        body: encodeTztBody({ Action: "49017", foo: "two" }, "request"),
      }));

      const requestLogs = await waitFor(() => {
        const entries = server.status().logs.filter((entry) => entry.kind === "request" && entry.protocol === "tcp");
        return entries.length === 2 && entries.every((entry) => entry.responseData !== undefined) ? entries : undefined;
      }, 5_000);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(requestLogs[0]?.connectionId, requestLogs[1]?.connectionId);
      assert.equal(server.status().logs.filter((entry) => entry.kind === "response" && entry.protocol === "tcp").length, 0);
      for (const entry of requestLogs) {
        const json = logJson(entry);
        const request = json.request as Record<string, string>;
        const response = json.response as Record<string, string>;
        assert.equal(json.type, "exchange");
        assert.equal(response.Grid, `reply-${request.foo}`);
      }
      firstSocket.destroy();
      secondSocket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server filters control frames and recognizes E007 request frames", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-tzt-e007-"));
  const received: Buffer[] = [];
  const upstream = net.createServer((socket) => {
    socket.on("data", (chunk: Buffer) => received.push(chunk));
    socket.on("error", () => undefined);
  });
  try {
    const control = mobileTztFrame({ action: 46, reqNo: "1" });
    const nativeRequests = NATIVE_LOG_FILTER_ACTIONS.map((action, index) => mobileTztFrame({
      action: Number(action),
      reqNo: String(10 + index),
    }));
    const business = mobileTztFrame({ action: 49001, reqNo: "7", magic: "E007" });
    const requestBytes = Buffer.concat([control, ...nativeRequests, business]);
    const fixture = await createFixture(directory);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });
    try {
      const started = await server.start();
      const socket = await connect(started.port);
      socket.write(requestBytes);
      const logs = await waitFor(() => {
        const entries = server.status().logs.filter((entry) => entry.kind === "request" && entry.protocol === "tcp");
        return entries.length >= 1 ? entries : undefined;
      }, 5_000);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(server.status().logs.filter((entry) => entry.kind === "request" && entry.protocol === "tcp").length, 1);
      assert.match(logs[0]?.message ?? "", /TZT 请求 · Action=49001 · Reqno=7/);
      const json = JSON.parse(logs[0]?.json ?? "{}") as Record<string, unknown>;
      assert.equal(json.Action, "49001");
      assert.equal("frame" in json, false);
      assert.equal((json.request as Record<string, unknown>).Reqno, "7");
      assert.equal(Buffer.concat(received).equals(requestBytes), true);
      socket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server serves Action=255 from the selected DownLoad directory", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-download-action-"));
  const received: Buffer[] = [];
  const upstream = net.createServer((socket) => {
    socket.on("data", (chunk: Buffer) => received.push(chunk));
    socket.on("error", () => undefined);
  });
  try {
    const fixture = await createFixture(directory);
    const resourceDirectory = path.join(fixture.encryptionDirectory, "DownLoad", "images");
    const resourcePayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
    const resourceTrailer = Buffer.alloc(4);
    resourceTrailer.writeUInt32LE(crc32(resourcePayload) >>> 0);
    const resourceBytes = Buffer.concat([resourcePayload, resourceTrailer]);
    const fullReqNo = "4437009312=0=0=0=0=9366.843==/download/images/example.png=9=4";
    await mkdir(resourceDirectory, { recursive: true });
    await writeFile(path.join(resourceDirectory, "example.png.d"), resourceBytes);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });
    try {
      const started = await server.start();
      const socket = await connect(started.port);
      const request = mobileTztFrame({
        action: 255,
        reqNo: "2",
        data: fullReqNo,
        body: encodeTztBody({
          Action: "255",
          ReqTag: fullReqNo,
          filename: "/download/images/example.png.d",
          IphoneKey: "4910208064",
        }, "request"),
      });
      const responsePromise = readTztFrame(socket);
      socket.write(request);
      const response = await responsePromise;
      const values = decodeMobileTztFrame(response);
      assert.equal(response.readUInt16LE(6), 255);
      assert.deepEqual(Object.keys(values), ["Action", "Reqno", "ErrorNo", "BinData", "Volume", "iPhoneKey"]);
      assert.equal(values.Action, "255");
      assert.equal(values.Reqno, fullReqNo);
      assert.equal(values.ErrorNo, String(resourceBytes.length));
      assert.equal(values.BinData, resourceBytes.toString("base64"));
      assert.equal(values.Volume, String(crc32(resourceBytes) >>> 0));
      assert.equal(values.iPhoneKey, "4910208064");
      const dataLength = request.readUInt16LE(10);
      const responseMetadata = response.subarray(12 + dataLength, 18 + dataLength);
      assert.deepEqual(responseMetadata.subarray(0, 2), Buffer.alloc(2));
      assert.ok(responseMetadata.readUInt32LE(2) > 0);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(received.length, 0);
      assert.equal(server.status().logs.some((entry) => entry.action === "255"), false);

      const missingRequest = mobileTztFrame({
        action: 255,
        reqNo: "3",
        data: "4437009312=3=0=0=0=0=9366.843==/download/images/missing.png=9=4",
        body: encodeTztBody({
          Action: "255",
          ReqTag: "4437009312=3=0=0=0=0=9366.843==/download/images/missing.png=9=4",
          filename: "/download/images/missing.png.d",
        }, "request"),
      });
      const missingResponsePromise = readTztFrame(socket);
      socket.write(missingRequest);
      const missingResponse = await missingResponsePromise;
      const missingValues = decodeMobileTztFrame(missingResponse);
      assert.equal(missingResponse.readUInt16LE(6), 255);
      assert.equal(missingValues.ErrorNo, "-202007");
      assert.equal(missingValues.Reqno, "4437009312=3=0=0=0=0=9366.843==/download/images/missing.png=9=4");
      assert.match(missingValues.ErrorMessage ?? "", /服务器不支持该文件的下载！/);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(received.length, 0);
      socket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server serves Action=3010 from local .d trailer CRCs", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-file-sync-"));
  const received: Buffer[] = [];
  const upstream = net.createServer((socket) => {
    socket.on("data", (chunk: Buffer) => received.push(chunk));
    socket.on("error", () => undefined);
  });
  try {
    const fixture = await createFixture(directory);
    const resourceDirectory = path.join(fixture.encryptionDirectory, "DownLoad", "newzt", "fengmian");
    const payload = Buffer.from("<html>new</html>", "utf8");
    const trailer = Buffer.alloc(4);
    const version = crc32(payload) >>> 0;
    trailer.writeUInt32LE(version);
    const fileBytes = Buffer.concat([payload, trailer]);
    await mkdir(resourceDirectory, { recursive: true });
    await writeFile(path.join(resourceDirectory, "ywbl_fengmian.html.d"), fileBytes);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });
    try {
      const started = await server.start();
      const socket = await connect(started.port);
      const request = mobileTztFrame({
        action: 3010,
        reqNo: "7",
        body: encodeTztBody({
          Action: "3010",
          Reqno: "7",
          ReqTag: "4774395456=7=2=0.2.4507053312=818488010513.985",
          IphoneKey: "0",
          GRID: [
            `/newzt/fengmian/ywbl_fengmian.html.d|${version}|`,
            `/newzt/fengmian/ywbl_fengmian.html.d=${version}`,
            "/newzt/fengmian/ywbl_fengmian.html.d=1",
            "/newzt/fengmian/not-exist.html.d|2|",
          ].join("\r\n"),
        }, "request"),
      });
      const responsePromise = readTztFrame(socket);
      socket.write(request);
      const response = await responsePromise;
      const values = decodeMobileTztFrame(response);
      assert.equal(response.readUInt16LE(6), 3010);
      assert.equal(values.Action, "3010");
      assert.equal(values.Reqno, "7");
      assert.equal(values.ErrorNo, "2");
      assert.equal(values.iPhoneKey, "0");
      assert.deepEqual((values.Grid ?? "").split("\r\n"), [
        "/newzt/fengmian/ywbl_fengmian.html.d|",
        "/newzt/fengmian/not-exist.html.d|",
      ]);
      const dataLength = response.readUInt16LE(10);
      assert.equal(response.subarray(12, 12 + dataLength).toString("utf8"), "7");
      assert.deepEqual(response.subarray(12 + dataLength, 18 + dataLength), Buffer.alloc(6));
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(received.length, 0);
      const logs = await waitFor(() => {
        const entries = server.status().logs.filter((entry) => entry.protocol === "tcp" && entry.action === "3010");
        return entries.length === 1 && entries[0]?.responseData !== undefined ? entries : undefined;
      }, 5_000);
      assert.equal(logs.length, 1);
      assert.equal(logs[0]?.kind, "request");
      assert.match(logs[0]?.responseData ?? "", /"ErrorNo": "2"/);
      socket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server rejects Action=255 when the selected directory has no DownLoad and never falls back upstream", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-empty-download-"));
  const received: Buffer[] = [];
  const upstream = net.createServer((socket) => {
    socket.on("data", (chunk: Buffer) => received.push(chunk));
    socket.on("error", () => undefined);
  });
  try {
    const fixture = await createFixture(directory);
    const emptyDirectory = path.join(directory, "empty-selection");
    await mkdir(emptyDirectory);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: emptyDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });
    try {
      const started = await server.start();
      assert.equal(started.state, "running");
      assert.match(started.warning ?? "", /DownLoad/);
      const socket = await connect(started.port);
      const request = mobileTztFrame({
        action: 255,
        reqNo: "9",
        body: encodeTztBody({
          Action: "255",
          Reqno: "9",
          filename: "/download/newzt/js/zt_index.js.d",
        }, "request"),
      });
      const responsePromise = readTztFrame(socket);
      socket.write(request);
      const values = decodeMobileTztFrame(await responsePromise);
      assert.equal(values.Action, "255");
      assert.equal(values.Reqno, "9");
      assert.equal(values.ErrorNo, "-202007");
      assert.match(values.ErrorMessage ?? "", /服务器不支持该文件的下载！/);
      assert.equal(values.BinData, undefined);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(Buffer.concat(received).length, 0);
      assert.equal(server.status().logs.some((entry) => entry.action === "255"), false);
      socket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server keeps B707 codec decoding compatibility", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-tzt-b707-"));
  const received: Buffer[] = [];
  const upstream = net.createServer((socket) => {
    socket.on("data", (chunk: Buffer) => received.push(chunk));
    socket.on("error", () => undefined);
  });
  try {
    const frame = Buffer.from(await codec.encode({ Action: "49002", Reqno: "5", foo: "bar" }, 14));
    assert.equal(frame.subarray(0, 2).toString("hex"), "b707");
    const fixture = await createFixture(directory);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });
    try {
      const started = await server.start();
      const socket = await connect(started.port);
      socket.write(frame);
      const log = await waitFor(() => server.status().logs.find((entry) => entry.kind === "request" && entry.protocol === "tcp"), 5_000);
      assert.match(log.message, /TZT 请求 · Action=49002 · Reqno=5/);
      const json = JSON.parse(log.json ?? "{}") as Record<string, unknown>;
      assert.equal(json.Action, "49002");
      assert.equal((json.request as Record<string, unknown>).foo, "bar");
      assert.equal((json.request as Record<string, unknown>).Action, "49002");
      assert.equal(Buffer.concat(received).equals(frame), true);
      socket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server serves B707 Action=255 with Win file payload and encrypted response", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-b707-download-"));
  const received: Buffer[] = [];
  const upstream = net.createServer((socket) => {
    socket.on("data", (chunk: Buffer) => received.push(chunk));
    socket.on("error", () => undefined);
  });
  try {
    const fixture = await createFixture(directory);
    const resourceDirectory = path.join(fixture.encryptionDirectory, "DownLoad", "vue", "UI4.0", "shouYe", "img");
    const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22, 0x33]);
    const trailer = Buffer.alloc(4);
    trailer.writeUInt32LE(crc32(payload) >>> 0);
    const stored = Buffer.concat([payload, trailer]);
    await mkdir(resourceDirectory, { recursive: true });
    await writeFile(path.join(resourceDirectory, "banner.png.d"), stored);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });
    try {
      const started = await server.start();
      const socket = await connect(started.port);
      const request = Buffer.from(await codec.encode({
        Action: "255",
        Reqno: "21",
        filename: String.raw`download\vue\UI4.0\shouYe\img\banner.png.d`,
        urlpath: "/vue/UI4.0/shouYe/img/banner.png",
      }, 21));
      const responsePromise = readTztFrame(socket);
      socket.write(request);
      const response = await responsePromise;
      assert.equal(response.subarray(0, 2).toString("hex"), "b707");
      assert.equal(response.readUInt16LE(6), 255);
      assert.equal(response.readUInt8(8), 1);
      const dataLength = request.readUInt32LE(11);
      assert.deepEqual(response.subarray(15, 15 + dataLength), request.subarray(15, 15 + dataLength));
      const fields = await codec.decode(response);
      assert.equal(fields.ErrorNo, String(stored.length));
      assert.equal(fields.BinData, stored.toString("base64"));
      assert.equal(fields.Volume, String(crc32(stored) >>> 0));
      assert.equal(fields.Action, "255");
      assert.equal(fields.HandleSerialNo, "21");
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(received.length, 0);
      assert.equal(server.status().logs.some((entry) => entry.action === "255"), false);

      const missingRequest = Buffer.from(await codec.encode({
        Action: "255",
        Reqno: "22",
        filename: "/vue/UI4.0/shouYe/img/missing.png.d",
      }, 22));
      const missingResponsePromise = readTztFrame(socket);
      socket.write(missingRequest);
      const missing = await codec.decode(await missingResponsePromise);
      assert.equal(missing.ErrorNo, "-202007");
      assert.match(String(missing.ErrorMessage), /服务器不支持该文件的下载！/);
      assert.equal(missing.Reqno, "22");
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(received.length, 0);
      socket.destroy();
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("local server marks an unfinished TZT frame without dumping binary data", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-tzt-incomplete-"));
  const received: Buffer[] = [];
  const packet = mobileTztFrame({ action: 49001, reqNo: "7" }).subarray(0, 20);
  const upstream = net.createServer((socket) => {
    socket.on("data", (chunk: Buffer) => received.push(chunk));
    socket.on("error", () => undefined);
  });
  try {
    const fixture = await createFixture(directory);
    await new Promise<void>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => resolve());
    });
    const upstreamAddress = upstream.address();
    assert.ok(upstreamAddress !== null && typeof upstreamAddress !== "string");
    const localService = new LocalService(
      { enabled: true, encryptionDirectory: fixture.encryptionDirectory, routeAddress: `127.0.0.1:${upstreamAddress.port}` },
      { configDirectory: fixture.configDirectory },
    );
    const server = new LocalServer({ localService, bindHost: "127.0.0.1", port: 0 });
    try {
      const started = await server.start();
      const socket = await connect(started.port);
      socket.write(packet);
      await new Promise((resolve) => setTimeout(resolve, 30));
      socket.destroy();
      const log = await waitFor(() => server.status().logs.find((entry) => entry.kind === "request" && entry.protocol === "tcp"), 5_000);
      assert.equal(Buffer.concat(received).length, 0);
      const json = JSON.parse(log.json ?? "{}") as Record<string, unknown>;
      assert.match(log.message, /TZT 请求 · Action=49001 · 帧不完整/);
      assert.equal(json.incomplete, true);
      assert.equal(json.Action, "49001");
      assert.equal("frameBytes" in json, false);
      assert.equal("expectedBytes" in json, false);
      assert.equal("frameHex" in json, false);
      assert.equal("framePreview" in json, false);
    } finally {
      await server.stop();
    }
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("classifies macOS en0 as WiFi and other interfaces as local", () => {
  assert.equal(classifyLocalServerLanScope("en0", "darwin"), "wifi");
  assert.equal(classifyLocalServerLanScope("en7", "darwin"), "local");
  assert.equal(classifyLocalServerLanScope("Wi-Fi", "win32"), "wifi");
  assert.equal(classifyLocalServerLanScope("wlan0", "linux"), "wifi");
});
