import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultConfig } from "../../../src/core/config/model";
import { ForwardingServiceManager, type ManagedForwardingService } from "../../../src/core/runtime/forwarding-service-manager";
import type { AppConfig, LogEntry, MockRule, ProxyWorkspace, RuntimeStatus } from "../../../src/shared/contracts";

function workspaceWithTwoInstances(): ProxyWorkspace {
  const first = createDefaultConfig();
  first.server.port = 18080;
  first.tcpTargets = [
    { id: "hq", name: "hq", host: "market.example.com", port: 7778, enabled: true },
    { id: "jy", name: "jy", host: "business.example.com", port: 7779, enabled: true },
  ];
  const second = createDefaultConfig();
  second.server.port = 18081;
  second.tcpTargets = [{ id: "second-target", name: "业务", host: "business.example.com", port: 7779, enabled: true }];
  return {
    version: 1,
    selectedInstanceId: "first",
    ...( { sharedValues: { ACCOUNT: "shared-account" } } as any),
    instances: [
      { id: "first", name: "行情代理", config: first, ...( { loginCache: { TOKEN: "first-token" } } as any) },
      { id: "second", name: "业务办理代理", config: second, ...( { loginCache: { TOKEN: "second-token" } } as any) },
    ],
  };
}

function mockRule(id: string, body: string): MockRule {
  return {
    id,
    name: `Mock ${id}`,
    enabled: true,
    method: "POST",
    match: `/api/${id}`,
    matchType: "exact",
    status: 200,
    delayMs: 0,
    headers: { "content-type": "application/json" },
    body,
  };
}

function fakeFactory() {
  return (config: AppConfig, persistence: { save(config: AppConfig): Promise<void> }): ManagedForwardingService => {
    let current = structuredClone(config);
    let state: RuntimeStatus["state"] = "stopped";
    const logs: LogEntry[] = [];
    return {
      start: async () => { state = "running"; return { state, requestCount: 0, tcpConnections: 0 }; },
      stop: async () => { state = "stopped"; return { state, requestCount: 0, tcpConnections: 0 }; },
      status: () => ({ state, requestCount: 0, tcpConnections: 0 }),
      getLogs: () => logs.map((entry) => ({ ...entry })),
      clearLogs: () => undefined,
      recordLog: (entry) => { logs.push({ ...entry }); },
      getConfig: () => structuredClone(current),
      saveConfig: async (next) => { current = structuredClone(next); await persistence.save(current); },
      mergeLocalValues: (values) => { current.localValues = { ...current.localValues, ...values }; void persistence.save(current); },
      getMapValues: () => ({ ...current.mapValues }),
      setMapValues: (values) => { current.mapValues = { ...values }; },
      getFileValues: () => Object.fromEntries(Object.entries(current.legacy?.files ?? {}).filter(([, value]) => typeof value === "string")) as Record<string, string>,
      setFileValue: (filename, value) => {
        const legacy = current.legacy ?? { files: {}, extra: {} };
        const files = { ...legacy.files };
        const normalized = filename.toUpperCase();
        for (const key of Object.keys(files)) if (key.toUpperCase() === normalized) delete files[key];
        files[normalized] = value;
        current.legacy = { ...legacy, files };
      },
      deleteFileValue: (filename) => {
        const files = current.legacy?.files ?? {};
        const wanted = filename.toUpperCase();
        for (const key of Object.keys(files)) if (key.toUpperCase() === wanted) delete files[key];
      },
      clearFileValues: () => {
        const legacy = current.legacy ?? { files: {}, extra: {} };
        const files = { ...legacy.files };
        for (const key of Object.keys(files)) if (typeof files[key] === "string") delete files[key];
        current.legacy = { ...legacy, files };
      },
    };
  };
}

test("starts two proxy instances independently", async () => {
  const workspace = workspaceWithTwoInstances();
  const manager = new ForwardingServiceManager({ workspace, workspaceStore: { save: async () => undefined }, serviceFactory: fakeFactory() });

  await manager.start("first");
  await manager.start("second");

  const summaries = manager.list();
  assert.equal(summaries.find((item) => item.id === "first")?.status.state, "running");
  assert.equal(summaries.find((item) => item.id === "second")?.status.state, "running");
});

test("persists mock rules through the managed service", async () => {
  let savedWorkspace: ProxyWorkspace | undefined;
  const manager = new ForwardingServiceManager({ workspace: workspaceWithTwoInstances(), workspaceStore: { save: async (workspace) => { savedWorkspace = workspace; } }, serviceFactory: fakeFactory() });
  const config = manager.getConfig();
  config.mockRules = [{
    id: "mock-1",
    name: "登录",
    enabled: true,
    method: "POST",
    match: "/api/login",
    matchType: "exact",
    status: 200,
    delayMs: 0,
    headers: { "content-type": "application/json" },
    body: "{}",
  }];
  await manager.saveConfig(config);
  assert.deepEqual(manager.getConfig().mockRules, config.mockRules);
  assert.deepEqual(savedWorkspace?.instances.find((instance) => instance.id === "first")?.config.mockRules, config.mockRules);
});

test("copies all mock rules to multiple environments and merges by id", async () => {
  const workspace = workspaceWithTwoInstances();
  const third = createDefaultConfig();
  third.server.port = 18082;
  workspace.instances.push({ id: "third", name: "测试代理", config: third, loginCache: {} });
  workspace.instances[0]!.config.mockRules = [mockRule("A", "source-a"), mockRule("B", "source-b")];
  workspace.instances[1]!.config.mockRules = [mockRule("B", "target-b"), mockRule("X", "target-x")];
  let savedWorkspace: ProxyWorkspace | undefined;
  const manager = new ForwardingServiceManager({
    workspace,
    workspaceStore: { save: async (next) => { savedWorkspace = next; } },
    serviceFactory: fakeFactory(),
  });

  const result = await manager.copyMockRules("first", ["second", "third"]);

  assert.equal(result.ok, true);
  assert.equal(result.copiedRuleCount, 2);
  assert.deepEqual(result.copiedInstanceIds, ["second", "third"]);
  assert.deepEqual(result.failedInstances, []);
  assert.deepEqual(manager.getConfig("second").mockRules?.map((entry) => entry.id), ["A", "B", "X"]);
  assert.equal(manager.getConfig("second").mockRules?.[1]?.body, "source-b");
  assert.deepEqual(manager.getConfig("third").mockRules?.map((entry) => entry.id), ["A", "B"]);
  assert.deepEqual(manager.getConfig("first").mockRules?.map((entry) => entry.id), ["A", "B"]);
  assert.deepEqual(savedWorkspace?.instances.find((entry) => entry.id === "second")?.config.mockRules?.map((entry) => entry.id), ["A", "B", "X"]);
});

test("copies mock rules into a running target without stopping it", async () => {
  const workspace = workspaceWithTwoInstances();
  workspace.instances[0]!.config.mockRules = [mockRule("A", "source-a")];
  const manager = new ForwardingServiceManager({ workspace, workspaceStore: { save: async () => undefined }, serviceFactory: fakeFactory() });
  await manager.start("second");

  const result = await manager.copyMockRules("first", ["second"]);

  assert.equal(result.ok, true);
  assert.equal(manager.status("second").state, "running");
  assert.equal(manager.getConfig("second").mockRules?.[0]?.body, "source-a");
});

test("rejects invalid mock copy targets before writing", async () => {
  const workspace = workspaceWithTwoInstances();
  workspace.instances[0]!.config.mockRules = [mockRule("A", "source-a")];
  const manager = new ForwardingServiceManager({ workspace, workspaceStore: { save: async () => undefined }, serviceFactory: fakeFactory() });

  await assert.rejects(() => manager.copyMockRules("first", []), /请选择目标环境/);
  await assert.rejects(() => manager.copyMockRules("first", ["first"]), /源环境不能作为目标环境/);
  await assert.rejects(() => manager.copyMockRules("first", ["second", "second"]), /目标环境不能重复/);
  await assert.rejects(() => manager.copyMockRules("missing", ["second"]), /代理实例不存在/);
  await assert.rejects(() => manager.copyMockRules("first", ["missing"]), /代理实例不存在/);

  workspace.instances[0]!.config.mockRules = [];
  const emptyManager = new ForwardingServiceManager({ workspace, workspaceStore: { save: async () => undefined }, serviceFactory: fakeFactory() });
  await assert.rejects(() => emptyManager.copyMockRules("first", ["second"]), /没有可复制的 Mock 规则/);
});

test("reports failed and unprocessed target environments", async () => {
  const workspace = workspaceWithTwoInstances();
  const third = createDefaultConfig();
  third.server.port = 18082;
  workspace.instances.push({ id: "third", name: "测试代理", config: third, loginCache: {} });
  workspace.instances[0]!.config.mockRules = [mockRule("A", "source-a")];
  const manager = new ForwardingServiceManager({
    workspace,
    workspaceStore: { save: async () => undefined },
    serviceFactory: (config, persistence) => {
      const service = fakeFactory()(config, persistence);
      return config.server.port === 18081
        ? { ...service, saveConfig: async () => { throw new Error("磁盘写入失败"); } }
        : service;
    },
  });

  const result = await manager.copyMockRules("first", ["second", "third"]);

  assert.equal(result.ok, false);
  assert.deepEqual(result.copiedInstanceIds, []);
  assert.deepEqual(result.failedInstances?.map((entry) => [entry.id, entry.error]), [
    ["second", "磁盘写入失败"],
    ["third", "未执行"],
  ]);
});

test("starts and stops all proxy instances", async () => {
  const manager = new ForwardingServiceManager({ workspace: workspaceWithTwoInstances(), workspaceStore: { save: async () => undefined }, serviceFactory: fakeFactory() });

  await manager.startAll();
  assert.equal(manager.status("first").state, "running");
  assert.equal(manager.status("second").state, "running");

  await manager.stopAll();
  assert.equal(manager.status("first").state, "stopped");
  assert.equal(manager.status("second").state, "stopped");
});

test("renames a proxy instance and persists the new name", async () => {
  let savedWorkspace: ProxyWorkspace | undefined;
  const manager = new ForwardingServiceManager({ workspace: workspaceWithTwoInstances(), workspaceStore: { save: async (workspace) => { savedWorkspace = workspace; } }, serviceFactory: fakeFactory() });

  await manager.rename("first", "  行情长名称  ");

  assert.equal(manager.list().find((item) => item.id === "first")?.name, "行情长名称");
  assert.equal(savedWorkspace?.instances.find((item) => item.id === "first")?.name, "行情长名称");
  await assert.rejects(() => manager.rename("first", "   "), /代理名称不能为空/);
});

test("removes a proxy instance, stops it, selects the remaining instance, and persists the workspace", async () => {
  let savedWorkspace: ProxyWorkspace | undefined;
  const manager = new ForwardingServiceManager({ workspace: workspaceWithTwoInstances(), workspaceStore: { save: async (workspace) => { savedWorkspace = workspace; } }, serviceFactory: fakeFactory() });

  await manager.start("first");
  await manager.remove("first");

  assert.deepEqual(manager.list().map((instance) => instance.id), ["second"]);
  assert.equal(manager.getSelectedInstanceId(), "second");
  assert.equal(savedWorkspace?.selectedInstanceId, "second");
  assert.deepEqual(savedWorkspace?.instances.map((instance) => instance.id), ["second"]);
  assert.throws(() => manager.status("first"), /代理实例不存在/);
});

test("does not remove the last proxy instance", async () => {
  const workspace = workspaceWithTwoInstances();
  workspace.instances = [workspace.instances[0]!];
  const manager = new ForwardingServiceManager({ workspace, workspaceStore: { save: async () => undefined }, serviceFactory: fakeFactory() });

  await assert.rejects(() => manager.remove("first"), /至少保留一个代理实例/);
  assert.equal(manager.list().length, 1);
});

test("uses the jy forwarding address in the instance summary", () => {
  const manager = new ForwardingServiceManager({ workspace: workspaceWithTwoInstances(), workspaceStore: { save: async () => undefined }, serviceFactory: fakeFactory() });

  assert.equal(manager.list().find((item) => item.id === "first")?.target, "business.example.com:7779");
});

test("rejects a port conflict without stopping the running instance", async () => {
  const workspace = workspaceWithTwoInstances();
  workspace.instances[1]!.config.server.port = workspace.instances[0]!.config.server.port;
  const manager = new ForwardingServiceManager({ workspace, workspaceStore: { save: async () => undefined }, serviceFactory: fakeFactory() });

  await manager.start("first");
  await assert.rejects(() => manager.start("second"), /端口 18080 已被行情代理占用/);
  assert.equal(manager.status("first").state, "running");
  assert.equal(manager.status("second").state, "stopped");
});

test("duplicates the selected proxy with a new port and independent config", async () => {
  const workspace = workspaceWithTwoInstances();
  const manager = new ForwardingServiceManager({ workspace, workspaceStore: { save: async () => undefined }, serviceFactory: fakeFactory() });

  const result = await manager.duplicate();

  assert.notEqual(result.id, "first");
  assert.equal(result.name, "行情代理 副本");
  assert.notEqual(result.port, 18080);
  assert.equal(manager.list().length, 3);
});

test("stopping one proxy does not stop another proxy", async () => {
  const workspace = workspaceWithTwoInstances();
  const manager = new ForwardingServiceManager({ workspace, workspaceStore: { save: async () => undefined }, serviceFactory: fakeFactory() });

  await manager.start("first");
  await manager.start("second");
  await manager.stop("first");

  assert.equal(manager.status("first").state, "stopped");
  assert.equal(manager.status("second").state, "running");
});

test("keeps shared values global and login cache isolated by proxy", async () => {
  const workspace = workspaceWithTwoInstances();
  const runtimeValues = new Map<string, Record<string, string>>();
  const manager = new ForwardingServiceManager({
    workspace,
    workspaceStore: { save: async () => undefined },
    serviceFactory: (config, persistence) => {
      const service = fakeFactory()(config, persistence);
      const original = service.getConfig;
      return {
        ...service,
        setRuntimeValues: (values: Record<string, string>) => { runtimeValues.set(config.server.port.toString(), values); },
        getConfig: () => original(),
      } as any;
    },
  });

  assert.deepEqual(manager.getSharedValues(), { ACCOUNT: "shared-account" });
  assert.deepEqual(manager.getLoginCache("first"), { TOKEN: "first-token" });
  await manager.saveSharedValues({ ACCOUNT: "new-account", REGION: "cn" });
  await manager.saveLoginCache({ TOKEN: "updated-first-token" }, "first");

  assert.deepEqual(manager.getLoginCache("first"), { TOKEN: "updated-first-token" });
  assert.deepEqual(manager.getLoginCache("second"), { TOKEN: "second-token" });
  assert.deepEqual(runtimeValues.get("18080"), { ACCOUNT: "new-account", REGION: "cn", TOKEN: "updated-first-token" });
  assert.deepEqual(runtimeValues.get("18081"), { ACCOUNT: "new-account", REGION: "cn", TOKEN: "second-token" });
});

test("does not copy login cache when duplicating a proxy", async () => {
  const manager = new ForwardingServiceManager({ workspace: workspaceWithTwoInstances(), workspaceStore: { save: async () => undefined }, serviceFactory: fakeFactory() });
  const duplicate = await manager.duplicate();
  assert.deepEqual(manager.getLoginCache(duplicate.id), {});
});

test("views and edits map cache on the selected proxy without affecting another proxy", async () => {
  const workspace = workspaceWithTwoInstances();
  workspace.instances[0]!.config.mapValues = { INITIAL: "first-value" };
  let savedWorkspace: ProxyWorkspace | undefined;
  const manager = new ForwardingServiceManager({
    workspace,
    workspaceStore: { save: async (next) => { savedWorkspace = next; } },
    serviceFactory: fakeFactory(),
  });

  assert.deepEqual(manager.getMapValues("first"), { INITIAL: "first-value" });
  await manager.saveMapValues({ UPDATED: "second-value" }, "first");

  assert.deepEqual(manager.getMapValues("first"), { UPDATED: "second-value" });
  assert.deepEqual(manager.getMapValues("second"), {});
  assert.deepEqual(savedWorkspace?.instances.find((instance) => instance.id === "first")?.config.mapValues, { UPDATED: "second-value" });
});

test("views and deletes file cache on the selected proxy while preserving legacy file entries", async () => {
  const workspace = workspaceWithTwoInstances();
  workspace.instances[0]!.config.legacy = { files: { "A.TXT": "first-value", "config.js": { source: true } }, extra: {} };
  let savedWorkspace: ProxyWorkspace | undefined;
  const manager = new ForwardingServiceManager({
    workspace,
    workspaceStore: { save: async (next) => { savedWorkspace = next; } },
    serviceFactory: fakeFactory(),
  });

  assert.deepEqual(manager.getFileValues("first"), { "A.TXT": "first-value" });
  await manager.deleteFileValue("a.txt", "first");

  assert.deepEqual(manager.getFileValues("first"), {});
  const savedFiles = savedWorkspace?.instances.find((instance) => instance.id === "first")?.config.legacy?.files;
  assert.deepEqual(savedFiles, { "config.js": { source: true } });
});

test("adds and edits file cache on the selected proxy while preserving legacy file entries", async () => {
  const workspace = workspaceWithTwoInstances();
  workspace.instances[0]!.config.legacy = { files: { "config.js": { source: true } }, extra: {} };
  let savedWorkspace: ProxyWorkspace | undefined;
  const manager = new ForwardingServiceManager({
    workspace,
    workspaceStore: { save: async (next) => { savedWorkspace = next; } },
    serviceFactory: fakeFactory(),
  });

  await manager.saveFileValue("new.txt", "first-value", "first");
  assert.deepEqual(manager.getFileValues("first"), { "NEW.TXT": "first-value" });
  assert.deepEqual(manager.getFileValues("second"), {});

  await manager.saveFileValue("NEW.TXT", "second-value", "first");
  assert.deepEqual(manager.getFileValues("first"), { "NEW.TXT": "second-value" });
  const savedFiles = savedWorkspace?.instances.find((instance) => instance.id === "first")?.config.legacy?.files;
  assert.deepEqual(savedFiles, { "NEW.TXT": "second-value", "config.js": { source: true } });

  await manager.clearFileValues("first");
  assert.deepEqual(manager.getFileValues("first"), {});
  assert.deepEqual(savedWorkspace?.instances.find((instance) => instance.id === "first")?.config.legacy?.files, { "config.js": { source: true } });

  await assert.rejects(() => manager.saveFileValue("../bad.txt", "x", "first"), /路径分隔符/);
});

test("routes automatic login capture into the selected proxy cache", async () => {
  const workspace = workspaceWithTwoInstances();
  const captures = new Map<number, (values: Record<string, string>) => void>();
  const manager = new ForwardingServiceManager({
    workspace,
    workspaceStore: { save: async () => undefined },
    serviceFactory: (config, persistence, options) => {
      if (options?.onLoginValuesChanged !== undefined) captures.set(config.server.port, options.onLoginValuesChanged);
      return fakeFactory()(config, persistence);
    },
  });

  captures.get(18080)?.({ SESSIONNO: "9" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(manager.getLoginCache("first").SESSIONNO, "9");
  assert.equal(manager.getLoginCache("second").SESSIONNO, undefined);
});

/** 验证防抖窗口内多次登录缓存更新只落盘一次，且最后一次值完整保留。 */
test("coalesces workspace persistence for rapid login cache captures", async () => {
  const workspace = workspaceWithTwoInstances();
  const captures: Array<(values: Record<string, string>) => void> = [];
  let saves = 0;
  const manager = new ForwardingServiceManager({
    workspace,
    loginPersistDelayMs: 10,
    workspaceStore: { save: async () => { saves += 1; } },
    serviceFactory: (config, persistence, options) => {
      if (options?.onLoginValuesChanged !== undefined) captures.push(options.onLoginValuesChanged);
      return fakeFactory()(config, persistence);
    },
  });

  captures[0]?.({ SESSIONNO: "1" });
  captures[0]?.({ TOKEN: "captured" });
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(saves, 1);
  assert.deepEqual(manager.getLoginCache("first"), { SESSIONNO: "1", TOKEN: "captured" });
});

/** 验证关闭管理器会立即冲刷尚未到期的登录缓存写入，避免进程退出丢数据。 */
test("flushes deferred login cache persistence when the manager closes", async () => {
  const captures: Array<(values: Record<string, string>) => void> = [];
  let savedWorkspace: ProxyWorkspace | undefined;
  const manager = new ForwardingServiceManager({
    workspace: workspaceWithTwoInstances(),
    loginPersistDelayMs: 60_000,
    workspaceStore: { save: async (workspace) => { savedWorkspace = workspace; } },
    serviceFactory: (config, persistence, options) => {
      if (options?.onLoginValuesChanged !== undefined) captures.push(options.onLoginValuesChanged);
      return fakeFactory()(config, persistence);
    },
  });

  captures[0]?.({ TOKEN: "pending" });
  await manager.close();

  assert.equal(savedWorkspace?.instances.find((instance) => instance.id === "first")?.loginCache.TOKEN, "pending");
});

test("clears logs on the currently selected proxy instance", async () => {
  const clearedPorts: number[] = [];
  const manager = new ForwardingServiceManager({
    workspace: workspaceWithTwoInstances(),
    workspaceStore: { save: async () => undefined },
    serviceFactory: (config, persistence) => {
      const service = fakeFactory()(config, persistence);
      return { ...service, clearLogs: () => { clearedPorts.push(config.server.port); } };
    },
  });

  manager.clearLogs();
  await manager.select("second");
  manager.clearLogs();

  assert.deepEqual(clearedPorts, [18080, 18081]);
});

test("routes manual request logs to the currently selected proxy instance", async () => {
  const manager = new ForwardingServiceManager({ workspace: workspaceWithTwoInstances(), workspaceStore: { save: async () => undefined }, serviceFactory: fakeFactory() });
  const entry: LogEntry = { timestamp: "2026-11-23T10:00:00.000Z", level: "info", message: "POST /reqxml", requestType: "http", requestPath: "/reqxml" };

  manager.recordLog(entry);
  assert.deepEqual(manager.getLogs("first"), [entry]);
  assert.deepEqual(manager.getLogs("second"), []);

  await manager.select("second");
  manager.recordLog({ ...entry, timestamp: "2026-11-23T10:00:01.000Z" });
  assert.deepEqual(manager.getLogs("first"), [entry]);
  assert.equal(manager.getLogs("second").length, 1);
});
