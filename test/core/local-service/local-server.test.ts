import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import type { TcpBridgeLike } from "../../../src/core/http/http-proxy";
import { classifyLocalServerLanScope, LocalServer } from "../../../src/core/local-service/local-server";
import { LocalService } from "../../../src/core/local-service/local-service";
import { createTztCodec } from "../../../src/core/tcp/tzt-codec";

const codec = createTztCodec();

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

const TZT_BASE_KEY = Buffer.from("30123986980765266589765895232064", "ascii");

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

function encodeTztBody(values: Record<string, string>, direction: "request" | "response"): Buffer {
  const random = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
  const key = Buffer.from(TZT_BASE_KEY);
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
  return Buffer.concat([random, Buffer.from([0, 0, 0]), rc4Rotated(key, encodeKeyValues(values)), Buffer.from([0, 0, 0])]);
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

    const logged = server.status();
    assert.ok(logged.logs.some((entry) => entry.kind === "request" && entry.requestPath === "/DownLoad/app.js.d" && entry.statusCode === 200));
    assert.ok(logged.logs.every((entry) => entry.kind === "request"));
    assert.equal(server.clearLogs().logs.length, 0);

    const stopped = await server.stop();
    assert.equal(stopped.state, "stopped");
    await assert.rejects(request(started.port, "GET", "/DownLoad/app.js.d"));
  } finally {
    await server?.stop().catch(() => undefined);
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

test("local server records TZT responses separately and keeps unmatched responses", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-tzt-response-"));
  const request = mobileTztFrame({
    action: 3010,
    reqNo: "6",
    body: encodeTztBody({
      ReqTag: "4774395456=6=2=0.2.4507053312=818488010513.985",
      foo: "bar",
    }, "request"),
  });
  const matchedResponse = mobileTztFrame({
    action: 3010,
    reqNo: "6",
    data: "4774395456=6=2=0.2.4507053312=818488010513.985",
    body: encodeTztBody({ Action: "3010", Reqno: "6", ErrorNo: "0", Grid: "a|b" }, "response"),
  });
  const unmatchedResponse = mobileTztFrame({
    action: 3010,
    reqNo: "999",
    data: "4774395456=999=2=0.2.4507053312=818488010513.985",
    body: encodeTztBody({ Action: "3010", Reqno: "999", ErrorNo: "0", Grid: "c|d" }, "response"),
  });
  const fileDownloadResponse = mobileTztFrame({
    action: 255,
    reqNo: "1000",
    data: "4774395456=1000=2=0.2.4507053312=818488010513.985",
    body: encodeTztBody({ Action: "255", Reqno: "1000", ErrorNo: "0", BinData: "aGVsbG8=" }, "response"),
  });
  const upstream = net.createServer((socket) => {
    let replied = false;
    socket.on("data", () => {
      if (replied) return;
      replied = true;
      socket.write(Buffer.concat([matchedResponse, unmatchedResponse, fileDownloadResponse]));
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
        return requests.length >= 1 && responses.length >= 2 ? { requests, responses } : undefined;
      }, 5_000);
      assert.equal(logs.requests.length, 1);
      assert.equal(logs.responses.length, 2);
      const requestJson = JSON.parse(logs.requests[0]?.json ?? "{}") as Record<string, unknown>;
      assert.equal("response" in requestJson, false);
      assert.deepEqual(requestJson.request, {
        Action: "3010",
        Reqno: "6",
        ReqTag: "4774395456=6=2=0.2.4507053312=818488010513.985",
        foo: "bar",
      });

      const matchedLog = logs.responses.find((entry) => (JSON.parse(entry.json ?? "{}") as Record<string, unknown>).Reqno === "6");
      assert.ok(matchedLog !== undefined);
      assert.match(matchedLog.message, /TZT 应答 · Action=3010 · Reqno=6 · ErrorNo=0/);
      const matchedJson = JSON.parse(matchedLog.json ?? "{}") as Record<string, unknown>;
      assert.equal(matchedJson.type, "response");
      assert.equal(matchedJson.Action, "3010");
      assert.equal(matchedJson.ErrorNo, "0");
      assert.deepEqual(matchedJson.request, {
        Action: "3010",
        Reqno: "6",
        ReqTag: "4774395456=6=2=0.2.4507053312=818488010513.985",
        foo: "bar",
      });
      assert.deepEqual(matchedJson.response, { Action: "3010", Reqno: "6", ErrorNo: "0", Grid: "a|b" });
      assert.equal(typeof matchedJson.durationMs, "number");

      const unmatchedLog = logs.responses.find((entry) => (JSON.parse(entry.json ?? "{}") as Record<string, unknown>).Reqno === "999");
      assert.ok(unmatchedLog !== undefined);
      const unmatchedJson = JSON.parse(unmatchedLog.json ?? "{}") as Record<string, unknown>;
      assert.equal(unmatchedJson.durationMs, undefined);
      assert.equal("request" in unmatchedJson, false);
      assert.deepEqual(unmatchedJson.response, { Action: "3010", Reqno: "999", ErrorNo: "0", Grid: "c|d" });
      assert.equal(logs.responses.some((entry) => (JSON.parse(entry.json ?? "{}") as Record<string, unknown>).Action === "255"), false);
      socket.destroy();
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
    const fileDownload = mobileTztFrame({
      action: 255,
      reqNo: "2",
      body: encodeTztBody({
        Action: "255",
        Reqno: "2",
        filename: "/download/images/example.png.d",
      }, "request"),
    });
    const business = mobileTztFrame({ action: 49001, reqNo: "7", magic: "E007" });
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
      socket.write(Buffer.concat([control, fileDownload, business]));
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
      assert.equal(Buffer.concat(received).equals(Buffer.concat([control, fileDownload, business])), true);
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

test("local server marks an unfinished TZT frame without dumping binary data", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "local-forwarder-local-server-tzt-incomplete-"));
  const received: Buffer[] = [];
  const packet = mobileTztFrame({ action: 49001, reqNo: "7" }).subarray(0, 20);
  const reply = mobileTztFrame({ action: 49001, reqNo: "7" }).subarray(0, 20);
  const upstream = net.createServer((socket) => {
    socket.on("data", (chunk: Buffer) => {
      received.push(chunk);
      socket.write(reply);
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
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect(started.port, "127.0.0.1", () => socket.write(packet));
        socket.once("data", () => {
          socket.destroy();
          resolve();
        });
        socket.once("error", reject);
      });
      assert.equal(Buffer.concat(received).equals(packet), true);
      const log = await waitFor(() => server.status().logs.find((entry) => entry.kind === "request" && entry.protocol === "tcp"), 5_000);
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
