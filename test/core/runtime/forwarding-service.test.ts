import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { createDefaultConfig } from "../../../src/core/config/model";
import { ForwardingService } from "../../../src/core/runtime/forwarding-service";
import type { TztCodec } from "../../../src/core/tcp/tzt-codec";
import type { AppConfig, LocalServerState, LogEntry, MockRule } from "../../../src/shared/contracts";

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen({ host: "127.0.0.1", port: 0 }, () => resolve()); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

/**
 * 轮询等待后台自动重启完成。
 *
 * @param predicate 条件满足时返回 true。
 * @param timeoutMs 最长等待时间，超时抛出错误避免测试永久挂起。
 */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

interface FakeHttpRecorder {
  /** 已创建的 HTTP 运行时启动次数。 */
  startCalls: number;
  /** 已创建运行时收到的停止次数。 */
  stopCalls: number;
  /** 每次启动实际使用的监听端口。 */
  ports: number[];
  /** 每次启动实际使用的请求超时。 */
  timeouts: number[];
}

/**
 * 创建只记录启停与监听参数的 HTTP 运行时工厂。
 *
 * @param recorder 跨多次启动共享的调用记录。
 * @param failPort 可选的失败端口；命中时抛错以模拟新配置无法启动。
 * @returns 可直接传给 ForwardingService 的 httpFactory。
 */
function createFakeHttpFactory(recorder: FakeHttpRecorder, failPort?: number) {
  return (options: { port: number; timeoutMs: number }) => ({
    start: async () => {
      recorder.startCalls += 1;
      recorder.ports.push(options.port);
      recorder.timeouts.push(options.timeoutMs);
      if (options.port === failPort) throw new Error(`port ${options.port} unavailable`);
      return { host: "127.0.0.1", port: options.port };
    },
    stop: async () => { recorder.stopCalls += 1; },
    getStats: () => ({ requestCount: 0, successCount: 0, totalDurationMs: 0, tcpConnections: 0 }),
    getValues: () => ({ localValues: {}, mapValues: {}, fileValues: {} }),
  }) as never;
}

test("service starts, reports status, and stops all listeners", async () => {
  const config = createDefaultConfig();
  config.server.port = await freePort();
  config.cache.rootDir = await mkdtemp(path.join(os.tmpdir(), "forwarder-service-"));
  const service = new ForwardingService({ config });
  try {
    assert.equal(service.status().state, "stopped");
    await service.start();
    assert.equal(service.status().state, "running");
    await service.stop();
    assert.equal(service.status().state, "stopped");
    await service.stop();
  } finally {
    await service.stop();
  }
});

test("does not close an injected codec when one service stops", async () => {
  const config = createDefaultConfig();
  config.server.port = await freePort();
  config.cache.rootDir = await mkdtemp(path.join(os.tmpdir(), "forwarder-service-shared-codec-"));
  let closeCalls = 0;
  let receivedCodec: TztCodec | undefined;
  const codec: TztCodec = {
    rc4: (data) => Buffer.from(data),
    rc4Batch: (data) => data.map((entry) => Buffer.from(entry)),
    encode: () => Buffer.alloc(0),
    decode: () => ({}),
    close: async () => { closeCalls += 1; },
  };
  const service = new ForwardingService({
    config,
    codec,
    tcpFactory: (options) => {
      receivedCodec = options.codec;
      return { request: async () => ({}), close: async () => undefined };
    },
    httpFactory: () => ({
      start: async () => ({ host: "127.0.0.1", port: config.server.port }),
      stop: async () => undefined,
      getStats: () => ({ requestCount: 0, successCount: 0, totalDurationMs: 0, tcpConnections: 0 }),
      getValues: () => ({ localValues: {}, mapValues: {}, fileValues: {} }),
    }) as never,
  });

  try {
    await service.start();
    await service.stop();
    await service.start();
    await service.stop();
    assert.equal(receivedCodec, codec);
    assert.equal(closeCalls, 0);
  } finally {
    await service.stop();
  }
});

test("recovers an occupied 808x port before retrying startup", async () => {
  const config = createDefaultConfig();
  config.server.port = 8080;
  let startAttempts = 0;
  const recoveredPorts: number[] = [];
  const service = new ForwardingService({
    config,
    recoverOccupiedPort: async (port) => { recoveredPorts.push(port); },
    httpFactory: () => ({
      start: async () => {
        startAttempts += 1;
        if (startAttempts === 1) throw Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" });
        return { host: "127.0.0.1", port: 8080 };
      },
      stop: async () => undefined,
      getStats: () => ({ requestCount: 0, successCount: 0, totalDurationMs: 0, tcpConnections: 0 }),
      getValues: () => ({ localValues: {}, mapValues: {}, fileValues: {} }),
    }) as never,
  });

  try {
    const status = await service.start();
    assert.equal(status.state, "running");
    assert.equal(startAttempts, 2);
    assert.deepEqual(recoveredPorts, [8080]);
  } finally {
    await service.stop();
  }
});

test("does not recover a non-808x port after EADDRINUSE", async () => {
  const config = createDefaultConfig();
  config.server.port = 8090;
  let recoveryCalls = 0;
  const service = new ForwardingService({
    config,
    recoverOccupiedPort: async () => { recoveryCalls += 1; },
    httpFactory: () => ({
      start: async () => { throw Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" }); },
      stop: async () => undefined,
      getStats: () => ({ requestCount: 0, successCount: 0, totalDurationMs: 0, tcpConnections: 0 }),
      getValues: () => ({ localValues: {}, mapValues: {}, fileValues: {} }),
    }) as never,
  });

  await assert.rejects(() => service.start(), /EADDRINUSE/);
  assert.equal(recoveryCalls, 0);
  await service.stop();
});

test("serializes a stop requested while startup is still completing", async () => {
  const config = createDefaultConfig();
  config.server.port = await freePort();
  config.cache.rootDir = await mkdtemp(path.join(os.tmpdir(), "forwarder-service-race-"));
  const service = new ForwardingService({ config });

  const start = service.start();
  const stop = service.stop();
  await start;
  const stopped = await stop;

  try {
    assert.equal(stopped.state, "stopped");
    assert.equal(service.status().state, "stopped");
    await service.start();
    assert.equal(service.status().state, "running");
  } finally {
    await service.stop();
  }
});

test("service records start failures and can recover after stop", async () => {
  const config = createDefaultConfig();
  config.server.port = await freePort();
  const service = new ForwardingService({ config, httpFactory: () => ({ start: async () => { throw new Error("port failure"); }, stop: async () => undefined }) as never });
  await assert.rejects(() => service.start(), /port failure/);
  assert.equal(service.status().state, "error");
  await service.stop();
  assert.equal(service.status().state, "stopped");
});

test("merges manually captured login values into the active service and config", async () => {
  const config = createDefaultConfig();
  config.localValues = { OLD: "value" };
  const service = new ForwardingService({ config });
  service.mergeLocalValues({ TOKEN: "captured-token" });
  assert.deepEqual(service.getConfig().localValues, { OLD: "value", TOKEN: "captured-token" });
});

/** 验证请求模板、Mock 与运行时缓存变化只保存配置，不打断正在监听的代理。 */
test("keeps the running listener when only hot configuration changes", async () => {
  const config = createDefaultConfig();
  config.server.port = await freePort();
  config.cache.rootDir = await mkdtemp(path.join(os.tmpdir(), "forwarder-hot-config-"));
  const recorder: FakeHttpRecorder = { startCalls: 0, stopCalls: 0, ports: [], timeouts: [] };
  const persisted: AppConfig[] = [];
  const service = new ForwardingService({
    config,
    configRestartDelayMs: 0,
    configStore: { save: async (next) => { persisted.push(structuredClone(next)); } },
    httpFactory: createFakeHttpFactory(recorder),
  });

  try {
    await service.start();
    const hotConfig = service.getConfig();
    hotConfig.request = { host: "127.0.0.1", port: 6064, paramsText: "Action=100", transport: "http" };
    hotConfig.localValues = { TOKEN: "captured" };
    hotConfig.mapValues = { ROUTE: "hot" };
    hotConfig.legacy = { files: { ...(hotConfig.legacy?.files ?? {}), "CACHED.TXT": "hot-value" }, extra: hotConfig.legacy?.extra ?? {} };

    await service.saveConfig(hotConfig);
    // 即使配置了零延迟，也要给可能存在的错误重启留出一个事件循环窗口。
    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    assert.equal(service.status().state, "running");
    assert.equal(recorder.startCalls, 1);
    assert.equal(recorder.stopCalls, 0);
    assert.deepEqual(service.getConfig().request, hotConfig.request);
    assert.deepEqual(persisted.at(-1)?.request, hotConfig.request);
  } finally {
    await service.stop();
  }
});

/** 验证监听参数保存后自动停止旧监听并按新参数重新启动。 */
test("restarts the running proxy after listener configuration changes", async () => {
  const config = createDefaultConfig();
  config.server.port = await freePort();
  config.cache.rootDir = await mkdtemp(path.join(os.tmpdir(), "forwarder-restart-config-"));
  const recorder: FakeHttpRecorder = { startCalls: 0, stopCalls: 0, ports: [], timeouts: [] };
  const persisted: AppConfig[] = [];
  const service = new ForwardingService({
    config,
    configRestartDelayMs: 0,
    configStore: { save: async (next) => { persisted.push(structuredClone(next)); } },
    httpFactory: createFakeHttpFactory(recorder),
  });

  try {
    await service.start();
    const next = service.getConfig();
    next.server.timeoutMs += 500;
    await service.saveConfig(next);
    await waitFor(() => recorder.startCalls === 2 && service.status().state === "running");

    assert.equal(recorder.stopCalls, 1);
    assert.deepEqual(recorder.timeouts, [config.server.timeoutMs, next.server.timeoutMs]);
    assert.equal(persisted.at(-1)?.server.timeoutMs, next.server.timeoutMs);
  } finally {
    await service.stop();
  }
});

/** 验证连续保存多个监听字段只在静默窗口结束后停启一次。 */
test("coalesces consecutive listener edits into one restart", async () => {
  const config = createDefaultConfig();
  config.server.port = await freePort();
  config.cache.rootDir = await mkdtemp(path.join(os.tmpdir(), "forwarder-coalesce-config-"));
  const recorder: FakeHttpRecorder = { startCalls: 0, stopCalls: 0, ports: [], timeouts: [] };
  const service = new ForwardingService({
    config,
    configRestartDelayMs: 150,
    httpFactory: createFakeHttpFactory(recorder),
  });

  try {
    await service.start();
    const first = service.getConfig();
    first.server.timeoutMs += 100;
    const second = service.getConfig();
    second.server.timeoutMs += 200;
    // 两次保存会串行落盘，但共享同一个延迟窗口，只允许产生一次停启。
    await Promise.all([service.saveConfig(first), service.saveConfig(second)]);
    await waitFor(() => recorder.startCalls === 2 && service.status().state === "running");
    await new Promise<void>((resolve) => setTimeout(resolve, 80));

    assert.equal(recorder.startCalls, 2);
    assert.equal(recorder.stopCalls, 1);
    assert.equal(recorder.timeouts.at(-1), second.server.timeoutMs);
  } finally {
    await service.stop();
  }
});

/** 验证运行参数改回旧值时会取消尚未执行的自动重启。 */
test("cancels a pending restart when runtime configuration returns to the running snapshot", async () => {
  const config = createDefaultConfig();
  config.server.port = await freePort();
  config.cache.rootDir = await mkdtemp(path.join(os.tmpdir(), "forwarder-cancel-config-"));
  const recorder: FakeHttpRecorder = { startCalls: 0, stopCalls: 0, ports: [], timeouts: [] };
  const service = new ForwardingService({
    config,
    configRestartDelayMs: 100,
    httpFactory: createFakeHttpFactory(recorder),
  });

  try {
    await service.start();
    const changed = service.getConfig();
    changed.server.timeoutMs += 100;
    await service.saveConfig(changed);
    const reverted = service.getConfig();
    reverted.server.timeoutMs = config.server.timeoutMs;
    await service.saveConfig(reverted);
    await new Promise<void>((resolve) => setTimeout(resolve, 180));

    assert.equal(recorder.startCalls, 1);
    assert.equal(recorder.stopCalls, 0);
    assert.equal(service.status().state, "running");
  } finally {
    await service.stop();
  }
});

/** 验证新监听配置启动失败时保留最新热配置、恢复旧运行字段并重新监听。 */
test("rolls back the running listener but keeps hot config after a failed restart", async () => {
  const config = createDefaultConfig();
  config.server.port = await freePort();
  const unavailablePort = config.server.port === 65535 ? config.server.port - 1 : config.server.port + 1;
  config.cache.rootDir = await mkdtemp(path.join(os.tmpdir(), "forwarder-rollback-config-"));
  const recorder: FakeHttpRecorder = { startCalls: 0, stopCalls: 0, ports: [], timeouts: [] };
  const persisted: AppConfig[] = [];
  const service = new ForwardingService({
    config,
    configRestartDelayMs: 0,
    configStore: { save: async (next) => { persisted.push(structuredClone(next)); } },
    httpFactory: createFakeHttpFactory(recorder, unavailablePort),
  });

  try {
    await service.start();
    const next = service.getConfig();
    next.server.port = unavailablePort;
    next.request = { host: "127.0.0.1", port: 6064, paramsText: "Action=255", transport: "http" };
    await service.saveConfig(next);
    await waitFor(() => recorder.startCalls === 3 && service.status().state === "running" && service.status().error !== undefined);

    assert.equal(service.getConfig().server.port, config.server.port);
    assert.deepEqual(service.getConfig().request, next.request);
    assert.match(service.status().error ?? "", /配置变更未生效，已恢复原配置/);
    assert.equal(persisted.at(-1)?.server.port, config.server.port);
    assert.deepEqual(persisted.at(-1)?.request, next.request);
  } finally {
    await service.stop();
  }
});

/** 验证 Mock 规则同时下发到主代理与本地服务器，并在保存后热更新两处运行时。 */
test("applies mock rule changes to the running HTTP proxy without a restart", async () => {
  const config = createDefaultConfig();
  config.server.port = await freePort();
  config.cache.rootDir = await mkdtemp(path.join(os.tmpdir(), "forwarder-mock-config-"));
  const mockRule: MockRule = {
    id: "mock-login",
    name: "登录",
    enabled: true,
    method: "POST",
    match: "/api/login",
    status: 200,
    delayMs: 0,
    headers: { "content-type": "application/json" },
    body: "{\"ErrorNo\":\"0\"}",
  };
  config.mockRules = [mockRule];
  const runtimeUpdates: MockRule[][] = [];
  const localServerInitialRules: Array<readonly MockRule[] | undefined> = [];
  const localServerUpdates: MockRule[][] = [];
  const persisted: AppConfig[] = [];
  const localServerStatus = () => ({ state: "stopped" as const, bindHost: "0.0.0.0", port: 7778, lanAddresses: [], lanInterfaces: [] });
  const service = new ForwardingService({
    config,
    configStore: { save: async (next) => { persisted.push(structuredClone(next)); } },
    localServerFactory: (options) => {
      localServerInitialRules.push(options.mockRules);
      return {
        status: localServerStatus,
        start: async () => localServerStatus(),
        stop: async () => localServerStatus(),
        clearLogs: localServerStatus,
        disconnectConnection: localServerStatus,
        setMockRules: (rules) => { localServerUpdates.push(structuredClone(rules)); },
      };
    },
    httpFactory: () => ({
      start: async () => ({ host: "127.0.0.1", port: config.server.port }),
      stop: async () => undefined,
      getStats: () => ({ requestCount: 0, successCount: 0, totalDurationMs: 0, tcpConnections: 0 }),
      getValues: () => ({ localValues: {}, mapValues: {}, fileValues: {} }),
      setMockRules: (rules) => { runtimeUpdates.push(structuredClone(rules)); },
    }) as never,
  });

  assert.deepEqual(localServerInitialRules[0], [mockRule]);
  try {
    await service.start();
    const next = service.getConfig();
    next.mockRules = [{ ...mockRule, id: "mock-login-v2", body: "{\"ErrorNo\":\"1\"}" }];
    await service.saveConfig(next);
    assert.equal(service.status().state, "running");
    assert.deepEqual(service.getConfig().mockRules, next.mockRules);
    assert.deepEqual(runtimeUpdates.at(-1), next.mockRules);
    assert.deepEqual(localServerUpdates.at(-1), next.mockRules);
    assert.deepEqual(persisted.at(-1)?.mockRules, next.mockRules);
  } finally {
    await service.stop();
  }
});

test("reads and replaces map values before and during runtime", async () => {
  const config = createDefaultConfig();
  config.server.port = await freePort();
  config.cache.rootDir = await mkdtemp(path.join(os.tmpdir(), "forwarder-map-values-"));
  config.mapValues = { INITIAL: "first-value" };
  const service = new ForwardingService({ config });

  try {
    assert.deepEqual(service.getMapValues(), { INITIAL: "first-value" });
    service.setMapValues({ UPDATED: "second-value" });
    assert.deepEqual(service.getMapValues(), { UPDATED: "second-value" });

    await service.start();
    assert.deepEqual(service.getMapValues(), { UPDATED: "second-value" });
    service.setMapValues({ RUNTIME: "third-value" });
    assert.deepEqual(service.getMapValues(), { RUNTIME: "third-value" });
    assert.deepEqual(service.getConfig().mapValues, { RUNTIME: "third-value" });
  } finally {
    await service.stop();
  }
});

test("reads and deletes file values before and during runtime", async () => {
  const config = createDefaultConfig();
  config.server.port = await freePort();
  config.cache.rootDir = await mkdtemp(path.join(os.tmpdir(), "forwarder-file-values-"));
  config.legacy = { files: { "A.TXT": "first-value", "B.TXT": "second-value" }, extra: {} };
  const service = new ForwardingService({ config });

  try {
    assert.deepEqual(service.getFileValues(), { "A.TXT": "first-value", "B.TXT": "second-value" });
    service.deleteFileValue("a.txt");
    assert.deepEqual(service.getFileValues(), { "B.TXT": "second-value" });

    await service.start();
    assert.deepEqual(service.getFileValues(), { "B.TXT": "second-value" });
    service.deleteFileValue("b.txt");
    assert.deepEqual(service.getFileValues(), {});
    assert.deepEqual(service.getConfig().legacy?.files, {});
  } finally {
    await service.stop();
  }
});

test("clears file values without removing non-string legacy file entries", () => {
  const config = createDefaultConfig();
  config.legacy = { files: { "A.TXT": "first-value", "config.js": { source: true } }, extra: {} };
  const service = new ForwardingService({ config });

  service.clearFileValues();

  assert.deepEqual(service.getFileValues(), {});
  assert.deepEqual(service.getConfig().legacy?.files, { "config.js": { source: true } });
});

test("keeps the local server running when only unrelated configuration changes", async () => {
  const config = createDefaultConfig();
  config.server.port = await freePort();
  config.localService = { enabled: true, encryptionDirectory: "", routeAddress: "123.103.83.98:7777" };
  let state: LocalServerState = "running";
  let stopCalls = 0;
  let startCalls = 0;
  const localServerStatus = () => ({ state, bindHost: "0.0.0.0", port: 7778, lanAddresses: [], lanInterfaces: [] });
  const service = new ForwardingService({
    config,
    localServerFactory: () => ({
      status: localServerStatus,
      stop: async () => { stopCalls += 1; state = "stopped"; return localServerStatus(); },
      start: async () => { startCalls += 1; state = "running"; return localServerStatus(); },
      clearLogs: localServerStatus,
      disconnectConnection: localServerStatus,
    }),
    httpFactory: () => ({
      start: async () => ({ host: "127.0.0.1", port: config.server.port }),
      stop: async () => undefined,
      getStats: () => ({ requestCount: 0, successCount: 0, totalDurationMs: 0, tcpConnections: 0 }),
      getValues: () => ({ localValues: {}, mapValues: {}, fileValues: {} }),
    }) as never,
  });

  try {
    await service.start();
    const requestOnly = service.getConfig();
    requestOnly.request = { host: "127.0.0.1", port: 6064, paramsText: "Action=100", transport: "http" };
    await service.saveConfig(requestOnly);
    assert.equal(stopCalls, 0);
    assert.equal(startCalls, 0);

    const localServiceChanged = service.getConfig();
    localServiceChanged.localService = { ...localServiceChanged.localService!, routeAddress: "127.0.0.1:7777" };
    await service.saveConfig(localServiceChanged);
    assert.equal(stopCalls, 1);
    assert.equal(startCalls, 1);
  } finally {
    await service.stop();
  }
});

test("clears captured logs and accepts new entries afterward", async () => {
  const config = createDefaultConfig();
  let onLog: ((entry: LogEntry) => void) | undefined;
  const service = new ForwardingService({
    config,
    httpFactory: (options) => {
      onLog = options.onLog;
      return {
        start: async () => ({ host: "127.0.0.1", port: config.server.port }),
        stop: async () => undefined,
        getStats: () => ({ requestCount: 0, successCount: 0, totalDurationMs: 0, tcpConnections: 0 }),
        getValues: () => ({ localValues: {}, mapValues: {}, fileValues: {} }),
      } as never;
    },
  });

  try {
    await service.start();
    onLog?.({ timestamp: "2026-09-04T00:00:00.000Z", level: "info", message: "first", requestType: "fetch" });
    assert.equal(service.getLogs().length, 1);

    service.clearLogs();

    assert.deepEqual(service.getLogs(), []);
    onLog?.({ timestamp: "2026-09-04T00:00:01.000Z", level: "info", message: "second", requestType: "xhr" });
    assert.deepEqual(service.getLogs().map((entry) => entry.message), ["second"]);
  } finally {
    await service.stop();
  }
});

/** 验证日志增量协议：首次或清空后返回 reset，同一 revision 不重复返回，新增日志返回正确游标。 */
test("returns incremental log updates with reset revisions", () => {
  const config = createDefaultConfig();
  const service = new ForwardingService({ config });
  const first: LogEntry = { timestamp: "2026-09-04T00:00:00.000Z", level: "info", message: "first", requestType: "fetch" };
  const second: LogEntry = { timestamp: "2026-09-04T00:00:01.000Z", level: "info", message: "second", requestType: "xhr" };

  service.recordLog(first);
  service.recordLog(second);

  assert.deepEqual(service.getLogsAfter(0), { revision: 2, entries: [first, second], reset: true });
  assert.deepEqual(service.getLogsAfter(1), { revision: 2, entries: [second], reset: false });
  assert.deepEqual(service.getLogsAfter(2), { revision: 2, entries: [], reset: false });

  service.clearLogs();
  assert.deepEqual(service.getLogsAfter(2), { revision: 3, entries: [], reset: true });
  service.recordLog({ ...second, message: "third" });
  assert.deepEqual(service.getLogsAfter(3), {
    revision: 4,
    entries: [{ ...second, message: "third" }],
    reset: false,
  });
});
