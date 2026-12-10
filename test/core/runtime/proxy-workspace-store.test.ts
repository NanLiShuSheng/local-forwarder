import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDefaultConfig } from "../../../src/core/config/model";
import { ProxyWorkspaceStore } from "../../../src/core/runtime/proxy-workspace-store";
import type { ProxyWorkspace } from "../../../src/shared/contracts";
import { DEFAULT_LOCAL_VALUES } from "../../../src/shared/local-values";

test("migrates a legacy config into a default proxy instance", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "proxy-workspace-") );
  const workspacePath = path.join(directory, "instances.json");
  const config = createDefaultConfig();
  config.server.port = 8080;
  const store = new ProxyWorkspaceStore(workspacePath);

  const workspace = await store.load(async () => config);

  assert.equal(workspace.selectedInstanceId, "default");
  assert.deepEqual(workspace.instances.map((instance) => instance.name), ["默认代理"]);
  assert.equal(workspace.instances[0]?.config.server.port, 8080);
  assert.deepEqual((workspace as any).sharedValues, DEFAULT_LOCAL_VALUES);
  assert.deepEqual((workspace.instances[0] as any)?.loginCache, {});
  assert.equal((await readFile(workspacePath, "utf8")).includes("默认代理"), true);
});

test("migrates legacy instance local values into its login cache", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "proxy-workspace-"));
  const workspacePath = path.join(directory, "instances.json");
  const legacy = {
    version: 1,
    selectedInstanceId: "first",
    instances: [{ id: "first", name: "旧代理", config: { ...createDefaultConfig(), localValues: { TOKEN: "old-token" } } }],
  };
  await writeFile(workspacePath, JSON.stringify(legacy), "utf8");

  const workspace = await new ProxyWorkspaceStore(workspacePath).load(async () => { throw new Error("fallback should not run"); });

  assert.deepEqual((workspace as any).sharedValues, DEFAULT_LOCAL_VALUES);
  assert.deepEqual((workspace.instances[0] as any)?.loginCache, { TOKEN: "old-token" });
  assert.deepEqual(workspace.instances[0]?.config.localValues, {});
});

test("recovers shared local variables from the legacy local text", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "proxy-workspace-"));
  const workspacePath = path.join(directory, "instances.json");
  const config = { ...createDefaultConfig(), localText: "tztuniqueid = public-id\nMobileCode = 17000000000", localValues: { TOKEN: "login-token" } };
  await writeFile(workspacePath, JSON.stringify({
    version: 1,
    selectedInstanceId: "first",
    sharedValues: {},
    instances: [{ id: "first", name: "旧代理", config, loginCache: { TOKEN: "login-token" } }],
  }), "utf8");

  const workspace = await new ProxyWorkspaceStore(workspacePath).load(async () => { throw new Error("fallback should not run"); });

  assert.deepEqual((workspace as any).sharedValues, { TZTUNIQUEID: "public-id", MOBILECODE: "17000000000" });
  assert.deepEqual((workspace.instances[0] as any)?.loginCache, { TOKEN: "login-token" });
});

test("migrates legacy local service INI paths inside each proxy instance", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "proxy-workspace-"));
  const workspacePath = path.join(directory, "instances.json");
  const config = {
    ...createDefaultConfig(),
    localService: {
      enabled: true,
      h5jyIniPath: "/tmp/hscomm32/module/H5JY.ini",
      pswCodeIniPath: "/tmp/hscomm32/module/PSWCode.ini",
    },
  };
  await writeFile(workspacePath, JSON.stringify({
    version: 1,
    selectedInstanceId: "first",
    instances: [{ id: "first", name: "旧代理", config, loginCache: {} }],
  }), "utf8");

  const workspace = await new ProxyWorkspaceStore(workspacePath).load(async () => { throw new Error("fallback should not run"); });

  assert.deepEqual(workspace.instances[0]?.config.localService, {
    enabled: true,
    encryptionDirectory: "/tmp/hscomm32",
    routeAddress: "123.103.83.98:7777",
  });
});

test("saves and reloads multiple proxy instances", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "proxy-workspace-") );
  const store = new ProxyWorkspaceStore(path.join(directory, "instances.json"));
  const first = createDefaultConfig();
  const second = createDefaultConfig();
  second.server.port = 8081;
  const workspace: ProxyWorkspace = {
    version: 1,
    selectedInstanceId: "second",
    sharedValues: { ACCOUNT: "shared-account" },
    instances: [
      { id: "first", name: "行情代理", config: first, loginCache: {} },
      { id: "second", name: "业务办理代理", config: second, loginCache: {} },
    ],
  };

  await store.save(workspace);
  const loaded = await store.load(async () => { throw new Error("fallback should not run"); });

  assert.deepEqual(loaded, workspace);
});

test("does not replace existing shared values with defaults", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "proxy-workspace-"));
  const workspacePath = path.join(directory, "instances.json");
  const store = new ProxyWorkspaceStore(workspacePath);
  const workspace: ProxyWorkspace = {
    version: 1,
    selectedInstanceId: "first",
    sharedValues: { CUSTOM: "kept" },
    instances: [{ id: "first", name: "行情代理", config: createDefaultConfig(), loginCache: {} }],
  };

  await store.save(workspace);
  const loaded = await store.load(async () => { throw new Error("fallback should not run"); });

  assert.deepEqual(loaded.sharedValues, { CUSTOM: "kept" });
});

test("rejects an invalid workspace file", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "proxy-workspace-") );
  const workspacePath = path.join(directory, "instances.json");
  await writeFile(workspacePath, JSON.stringify({ version: 1, selectedInstanceId: "missing", instances: [] }), "utf8");
  const store = new ProxyWorkspaceStore(workspacePath);

  await assert.rejects(() => store.load(async () => createDefaultConfig()), /Invalid proxy workspace/);
});
