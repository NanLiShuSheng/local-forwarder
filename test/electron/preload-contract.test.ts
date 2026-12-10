import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "../..");

/** 验证编译后的 sandbox preload 不依赖共享前端模块，并按约定转发日志增量 revision。 */
test("compiled sandbox preload has no runtime dependency on shared contracts", () => {
  const preloadPath = path.join(projectRoot, "dist-electron/electron/preload.js");
  assert.equal(fs.existsSync(preloadPath), true);
  const preload = fs.readFileSync(preloadPath, "utf8");
  assert.doesNotMatch(preload, /src\/shared\/contracts/);
  assert.doesNotMatch(preload, /require\([^)]*contracts/);
  assert.match(preload, /selectProjectDirectory/);
  assert.doesNotMatch(preload, /importLegacy/);
  assert.doesNotMatch(preload, /exportConfig/);
  assert.match(preload, /selectEncryptionDirectory/);
  assert.match(preload, /saveEncryptionPreferences/);
  assert.match(preload, /encryptDirectory/);
  assert.match(preload, /cancelEncryption/);
  assert.match(preload, /onEncryptionProgress/);
  assert.match(preload, /selectDecryptionDirectory/);
  assert.match(preload, /saveDecryptionPreferences/);
  assert.match(preload, /decryptDirectory/);
  assert.match(preload, /onDecryptionProgress/);
  assert.match(preload, /sendRequest/);
  assert.match(preload, /compareRequests/);
  assert.match(preload, /getLocalServiceStatus: \(\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.localServiceStatus\)/);
  assert.match(preload, /reloadLocalService: \(\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.localServiceReload\)/);
  assert.match(preload, /startLocalService: \(\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.localServiceStart\)/);
  assert.match(preload, /stopLocalService: \(\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.localServiceStop\)/);
  assert.match(preload, /testLocalService: \(request\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.localServiceTest, request\)/);
  assert.match(preload, /selectLocalServiceDirectory: \(\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.localServiceSelectDirectory\)/);
  assert.match(preload, /disconnectLocalServiceConnection: \(id\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.localServiceDisconnect, id\)/);
  assert.match(preload, /clearLocalServiceLogs: \(\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.localServiceClearLogs\)/);
  assert.match(preload, /copyMockRules: \(sourceInstanceId, targetInstanceIds\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.copyMockRules, sourceInstanceId, targetInstanceIds\)/);
  assert.match(preload, /getMapValues/);
  assert.match(preload, /saveMapValues/);
  assert.match(preload, /getFileValues/);
  assert.match(preload, /saveFileValue/);
  assert.match(preload, /deleteFileValue/);
  assert.match(preload, /clearFileValues/);
  assert.match(preload, /clearLogs/);
  assert.match(preload, /logUpdates: \(revision\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.logUpdates, revision\)/);
  assert.match(preload, /trackUsageEvent/);
  assert.match(preload, /getAppVersion/);
  assert.match(preload, /getUpdateState/);
  assert.match(preload, /checkForUpdates/);
  assert.match(preload, /downloadUpdate/);
  assert.match(preload, /cancelUpdate/);
  assert.match(preload, /installUpdate/);
  assert.match(preload, /onUpdateState/);
  assert.match(preload, /getAppVersion: \(\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.getAppVersion\)/);
  assert.match(preload, /getUpdateState: \(\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.getUpdateState\)/);
  assert.match(preload, /checkForUpdates: \(\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.checkForUpdates\)/);
  assert.match(preload, /downloadUpdate: \(\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.downloadUpdate\)/);
  assert.match(preload, /cancelUpdate: \(\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.cancelUpdate\)/);
  assert.match(preload, /installUpdate: \(\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.invoke\(IPC_CHANNELS\.installUpdate\)/);
  assert.match(preload, /onUpdateState: \(listener\)[\s\S]*?(?:ipcRenderer|electron_1\.ipcRenderer)\.on\(IPC_CHANNELS\.updateState, handler\)[\s\S]*?return \(\) => (?:ipcRenderer|electron_1\.ipcRenderer)\.removeListener\(IPC_CHANNELS\.updateState, handler\)/);
});

test("compiled Electron entrypoints have no runtime dependency on shared contracts", () => {
  for (const entrypoint of ["main.js", "preload.js"]) {
    const compiled = fs.readFileSync(path.join(projectRoot, "dist-electron/electron", entrypoint), "utf8");
    assert.doesNotMatch(compiled, /src\/shared\/contracts/);
  }
});
