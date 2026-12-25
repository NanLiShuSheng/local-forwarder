import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { IPC_CHANNELS, type RuntimeStatus } from "../../src/shared/contracts";

/** 验证主进程 IPC 通道保持稳定，并新增独立的日志增量通道。 */
test("IPC channels expose stable runtime commands", () => {
  assert.deepEqual(IPC_CHANNELS, {
    getConfig: "config:get",
    getAppVersion: "app:version:get",
    openOfficialWebsite: "app:official-website:open",
    getUpdateState: "update:state:get",
    checkForUpdates: "update:check",
    downloadUpdate: "update:download",
    cancelUpdate: "update:cancel",
    installUpdate: "update:install",
    updateState: "update:state",
    saveConfig: "config:save",
    getSharedValues: "values:shared:get",
    saveSharedValues: "values:shared:save",
    getLoginCache: "values:login:get",
    saveLoginCache: "values:login:save",
    getMapValues: "values:map:get",
    saveMapValues: "values:map:save",
    getFileValues: "values:file:get",
    saveFileValue: "values:file:save",
    deleteFileValue: "values:file:delete",
    clearFileValues: "values:file:clear",
    selectProjectDirectory: "config:select-project-directory",
    selectEncryptionDirectory: "encryption:select-directory",
    getEncryptionPreferences: "encryption:get-preferences",
    saveEncryptionPreferences: "encryption:save-preferences",
    encryptDirectory: "encryption:run",
    cancelEncryption: "encryption:cancel",
    encryptionProgress: "encryption:progress",
    selectDecryptionDirectory: "decryption:select-directory",
    getDecryptionPreferences: "decryption:get-preferences",
    saveDecryptionPreferences: "decryption:save-preferences",
    decryptDirectory: "decryption:run",
    decryptionProgress: "decryption:progress",
    sendRequest: "request:send",
    compareRequests: "request:compare",
    testMock: "mock:test",
    localServiceStatus: "local-service:status",
    localServiceReload: "local-service:reload",
    localServiceStart: "local-service:start",
    localServiceStop: "local-service:stop",
    localServiceTest: "local-service:test",
    localServiceSelectDirectory: "local-service:select-directory",
    localServiceDisconnect: "local-service:disconnect",
    localServiceClearLogs: "local-service:clear-logs",
    copyMockRules: "mock:copy",
    listProxyInstances: "proxy-instances:list",
    selectProxyInstance: "proxy-instances:select",
    createProxyInstance: "proxy-instances:create",
    duplicateProxyInstance: "proxy-instances:duplicate",
    renameProxyInstance: "proxy-instances:rename",
    deleteProxyInstance: "proxy-instances:delete",
    start: "runtime:start",
    stop: "runtime:stop",
    startAll: "runtime:start-all",
    stopAll: "runtime:stop-all",
    status: "runtime:status",
    logs: "runtime:logs",
    logUpdates: "runtime:logs:updates",
    clearLogs: "runtime:logs:clear",
    trackUsageEvent: "analytics:event",
  });
  const status: RuntimeStatus = { state: "stopped", requestCount: 0, tcpConnections: 0 };
  assert.equal(status.state, "stopped");
});

test("update installation verifies that all proxy instances stopped", async () => {
  const source = await readFile("electron/main.ts", "utf8");
  assert.match(source, /IPC_CHANNELS\.cancelUpdate/);
  assert.match(source, /async function stopAllForUpdate/);
  assert.match(source, /await manager\.stopAll\(\);[\s\S]*?if \(!manager\.list\(\)\.every\(\(instance\) => instance\.status\.state === "stopped"\)\) \{[\s\S]*?return \{ ok: false, error: "代理未完全停止" \};/);
  assert.match(source, /stopAll: stopAllForUpdate/);
  assert.match(source, /let updateInstallInProgress = false/);
  assert.match(source, /if \(updateInstallInProgress\) throw new Error\("更新安装中，请稍候"\)/);
  assert.match(source, /onInstallStateChange: \(installing\) =>/);
  assert.match(source, /updateLifecycle\.trackStart\(\(\) => manager\.start\(id\)\)/);
  assert.match(source, /updateLifecycle\.trackStart\(\(\) => manager\.startAll\(\)\)/);
  assert.match(source, /await updateLifecycle\.waitForStarts\(\)/);
});

test("manual request responses mark only successful login cache captures", async () => {
  const source = await readFile("electron/main.ts", "utf8");
  assert.match(source, /let loginSuccess = false/);
  assert.match(source, /if \(loginValues !== undefined\) \{[\s\S]*?manager\.mergeLocalValues\(loginValues\);[\s\S]*?loginSuccess = true;/);
  assert.match(source, /manager\.recordLog\(createManualRequestLogEntry\(payload, result\)\)/);
  assert.match(source, /return \{ ok: true, \.\.\.result, loginSuccess \}/);
});

test("test identity customer query reuses the request debug endpoint", async () => {
  const source = await readFile("electron/main.ts", "utf8");
  const start = source.indexOf("const sendTestIdCardCustomerRequest = async");
  const end = source.indexOf("registerIpcHandler(policy, IPC_CHANNELS.getConfig", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const handlerSource = source.slice(start, end);
  assert.doesNotMatch(handlerSource, /routeAddress|parseLocalServiceRouteAddress/);
  assert.match(handlerSource, /const customerRequest: ManualRequestConfig = \{\s*host: payload\.host,\s*port: payload\.port,\s*paramsText,\s*transport: payload\.transport,/);
  assert.match(handlerSource, /const fundAccount = getTestIdCardFundAccount\(loginValues\);/);
  assert.match(handlerSource, /\.\.\.\(fundAccount === undefined \? \{\} : \{ fundAccount \}\)/);
});
