import { app, BrowserWindow, dialog, ipcMain, net, shell } from "electron";
import { stat } from "node:fs/promises";
import path from "node:path";
import { encryptDirectory } from "../src/core/encryption/encryptor";
import { readEncryptionPreferences, saveEncryptionPreferences } from "../src/core/encryption/preferences";
import { decryptDirectory as decryptDirectoryTree } from "../src/core/decryption/decryptor";
import { readDecryptionPreferences, saveDecryptionPreferences } from "../src/core/decryption/preferences";
import type { AppConfig, EncryptionMode, EncryptionProgress, LogEntry, ManualRequestConfig, ProxyInstanceSummary, TestIdCardResult, UpdateState } from "../src/shared/contracts";
import { ConfigStore } from "../src/core/config/config-store";
import { createDefaultConfig } from "../src/core/config/model";
import { ForwardingServiceManager } from "../src/core/runtime/forwarding-service-manager";
import { ProxyWorkspaceStore } from "../src/core/runtime/proxy-workspace-store";
import { getDecryptionPreferencesPath, getEncryptionEncoderPath, getEncryptionPreferencesPath, getLocalServiceConfigDirectory, getPreloadPath, getRendererIndexPath } from "./paths";
import { createRendererSecurityPolicy, type RendererSecurityPolicy } from "./security";
import { createSaveConfigHandler, createTrustedIpcHandler, type IpcHandler } from "./ipc";
import { runLocalMockTest } from "./mock-test";
import { createManualRequestLogEntry, extractManualLoginValues, ManualTcpRequestBridge, sendManualRequest } from "../src/core/request/manual-request";
import { parseLocalServiceRouteAddress } from "../src/core/local-service/route-address";
import { buildTestIdCardCustomerParams, isTestIdCardLoginRequest, parseTestIdCardCustomerInfo } from "../src/shared/test-id-card";
import { formatManualRequestParams } from "../src/shared/manual-request";
import { runResponseComparison } from "./response-compare";
import { getLocalServiceTestRequestValidationError, getManualRequestConfigValidationError, getMockTestRequestValidationError, getResponseCompareRequestValidationError, isValidLocalServiceTestRequest, isValidManualRequestConfig, isValidMockTestRequest, isValidResponseCompareRequest } from "../src/shared/validation";
import { createElectronUpdateAdapter, createUpdateService, type UpdateService } from "./update-service";
import { createUpdateLifecycleGate } from "./update-lifecycle";
import { createMacManualUpdateAdapter, createMacUpdateUrls } from "./mac-manual-update";
import { createUsageFeatureEvent, getUsageAnalyticsConfig, trackAppLaunch, trackUsageEvent } from "./usage-analytics";

const IPC_CHANNELS = {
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
  // 渲染进程通过版本游标读取日志增量，减少高频 IPC 的序列化成本。
  logUpdates: "runtime:logs:updates",
  clearLogs: "runtime:logs:clear",
  trackUsageEvent: "analytics:event",
} as const;

const OFFICIAL_WEBSITE_URL = "https://www.finbr.asia/";
const smokeMode = process.argv.includes("--smoke");
const macUpdateUrls = createMacUpdateUrls();
let manager: ForwardingServiceManager;
let configStore: ConfigStore;
let workspaceStore: ProxyWorkspaceStore;
let updateService: UpdateService | undefined;
let manualTcpBridge: ManualTcpRequestBridge | undefined;
let updateInstallInProgress = false;
let encryptionAbortController: AbortController | undefined;
const updateLifecycle = createUpdateLifecycleGate();
let quitting = false;

function registerIpcHandler(
  policy: RendererSecurityPolicy,
  channel: string,
  handler: IpcHandler,
): void {
  ipcMain.handle(channel, createTrustedIpcHandler(policy, handler));
}

async function getExistingDirectoryPath(value: string | undefined): Promise<string | undefined> {
  if (!value) return undefined;
  try {
    return (await stat(value)).isDirectory() ? value : undefined;
  } catch {
    return undefined;
  }
}

function registerIpcHandlers(policy: RendererSecurityPolicy): void {
  const sendTestIdCardCustomerRequest = async (
    payload: ManualRequestConfig,
    loginResponseBody: string,
    loginValues: Record<string, string>,
    timeoutMs: number,
  ): Promise<TestIdCardResult> => {
    try {
      const params = buildTestIdCardCustomerParams(payload.paramsText, loginResponseBody, loginValues);
      const paramsText = formatManualRequestParams(params);
      const routeAddress = manager.getConfig().localService?.routeAddress.trim() ?? "";
      const route = routeAddress === "" ? undefined : parseLocalServiceRouteAddress(routeAddress);
      if (route?.error !== undefined) throw new Error(`本地服务器路由地址无效：${route.error}`);
      const customerRequest: ManualRequestConfig = {
        host: route?.route?.host ?? payload.host,
        port: route?.route?.port ?? payload.port,
        paramsText,
        transport: route?.route === undefined ? payload.transport : route.route.transport === "http" ? "http" : "tzt",
      };

      const customerResult = await sendManualRequest(
        { ...customerRequest, timeoutMs },
        { tcpBridge: manualTcpBridge },
      );
      manager.recordLog(createManualRequestLogEntry(customerRequest, customerResult));
      try {
        return { ok: true, info: parseTestIdCardCustomerInfo(customerResult.body), durationMs: customerResult.durationMs };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "客户信息解析失败", durationMs: customerResult.durationMs };
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "客户信息查询失败" };
    }
  };

  registerIpcHandler(policy, IPC_CHANNELS.getConfig, () => manager.getConfig());
  registerIpcHandler(policy, IPC_CHANNELS.getAppVersion, () => app.getVersion());
  registerIpcHandler(policy, IPC_CHANNELS.openOfficialWebsite, () => shell.openExternal(OFFICIAL_WEBSITE_URL));
  registerIpcHandler(policy, IPC_CHANNELS.getUpdateState, () => getCurrentUpdateState());
  registerIpcHandler(policy, IPC_CHANNELS.checkForUpdates, () => updateService?.check() ?? { ok: true, skipped: true });
  registerIpcHandler(policy, IPC_CHANNELS.downloadUpdate, () => updateService?.download() ?? { ok: true, skipped: true });
  registerIpcHandler(policy, IPC_CHANNELS.cancelUpdate, () => updateService?.cancel() ?? { ok: true, skipped: true });
  registerIpcHandler(policy, IPC_CHANNELS.installUpdate, () => updateService?.install() ?? { ok: true, skipped: true });
  registerIpcHandler(
    policy,
    IPC_CHANNELS.saveConfig,
    createSaveConfigHandler(async (config) => {
      try {
        await manager.saveConfig(config);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "could not save configuration" };
      }
    }),
  );
  registerIpcHandler(policy, IPC_CHANNELS.getSharedValues, () => manager.getSharedValues());
  registerIpcHandler(policy, IPC_CHANNELS.saveSharedValues, async (_event, values) => {
    if (!isStringRecord(values)) return { ok: false, error: "本地变量格式无效" };
    try {
      await manager.saveSharedValues(values);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "本地变量保存失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.getLoginCache, () => manager.getLoginCache());
  registerIpcHandler(policy, IPC_CHANNELS.saveLoginCache, async (_event, values) => {
    if (!isStringRecord(values)) return { ok: false, error: "登录缓存格式无效" };
    try {
      await manager.saveLoginCache(values);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "登录缓存保存失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.getMapValues, (_event, id) => manager.getMapValues(typeof id === "string" && id.length > 0 ? id : undefined));
  registerIpcHandler(policy, IPC_CHANNELS.saveMapValues, async (_event, values, id) => {
    if (!isStringRecord(values)) return { ok: false, error: "本地缓存格式无效" };
    if (id !== undefined && (typeof id !== "string" || id.length === 0)) return { ok: false, error: "代理实例参数无效" };
    try {
      await manager.saveMapValues(values, id);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "本地缓存保存失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.getFileValues, (_event, id) => manager.getFileValues(typeof id === "string" && id.length > 0 ? id : undefined));
  registerIpcHandler(policy, IPC_CHANNELS.saveFileValue, async (_event, filename, value, id) => {
    if (typeof filename !== "string" || filename.length === 0) return { ok: false, error: "文件名无效" };
    if (typeof value !== "string") return { ok: false, error: "文件缓存内容无效" };
    if (id !== undefined && (typeof id !== "string" || id.length === 0)) return { ok: false, error: "代理实例参数无效" };
    try {
      await manager.saveFileValue(filename, value, id);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "文件缓存保存失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.deleteFileValue, async (_event, filename, id) => {
    if (typeof filename !== "string" || filename.length === 0) return { ok: false, error: "文件名无效" };
    if (id !== undefined && (typeof id !== "string" || id.length === 0)) return { ok: false, error: "代理实例参数无效" };
    try {
      await manager.deleteFileValue(filename, id);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "文件缓存删除失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.clearFileValues, async (_event, id) => {
    if (id !== undefined && (typeof id !== "string" || id.length === 0)) return { ok: false, error: "代理实例参数无效" };
    try {
      await manager.clearFileValues(id);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "文件缓存清空失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.listProxyInstances, (): ProxyInstanceSummary[] => manager.list());
  registerIpcHandler(policy, IPC_CHANNELS.selectProxyInstance, async (_event, id) => {
    if (typeof id !== "string" || id.length === 0) return { ok: false, error: "代理实例参数无效" };
    try {
      await manager.select(id);
      return { ok: true, instanceId: id };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "代理实例切换失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.createProxyInstance, async () => {
    try {
      return { ok: true, instance: await manager.create() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "新增代理实例失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.duplicateProxyInstance, async () => {
    try {
      return { ok: true, instance: await manager.duplicate() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "复制代理实例失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.renameProxyInstance, async (_event, id, name) => {
    if (typeof id !== "string" || id.length === 0 || typeof name !== "string") return { ok: false, error: "代理名称参数无效" };
    try {
      await manager.rename(id, name);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "代理名称保存失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.deleteProxyInstance, async (_event, id) => {
    if (typeof id !== "string" || id.length === 0) return { ok: false, error: "代理实例参数无效" };
    try {
      await manager.remove(id);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "删除代理实例失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.selectProjectDirectory, async () => {
    const defaultPath = await getExistingDirectoryPath(manager.getConfig().projectPath);
    const selected = await dialog.showOpenDialog({
      ...(defaultPath ? { defaultPath } : {}),
      properties: ["openDirectory"],
    });
    if (selected.canceled || selected.filePaths[0] === undefined) return { ok: false, canceled: true };
    return { ok: true, path: selected.filePaths[0] };
  });
  registerIpcHandler(policy, IPC_CHANNELS.selectEncryptionDirectory, async (_event, kind) => {
    if (kind !== "input" && kind !== "output") return { ok: false, error: "目录类型无效" };
    const preferencesPath = getEncryptionPreferencesPath(app.getPath("userData"));
    const preferences = await readEncryptionPreferences(preferencesPath).catch(() => undefined);
    const defaultPath = kind === "input" ? preferences?.inputDir : preferences?.outputDir;
    const selected = await dialog.showOpenDialog({
      ...(defaultPath ? { defaultPath } : {}),
      properties: ["openDirectory", "createDirectory"],
      title: kind === "input" ? "选择加密前文件夹目录" : "选择加密后文件夹目录",
    });
    if (selected.canceled || selected.filePaths[0] === undefined) return { ok: false, canceled: true };
    try {
      const preferences = await saveEncryptionPreferences(
        preferencesPath,
        kind === "input" ? { inputDir: selected.filePaths[0] } : { outputDir: selected.filePaths[0] },
      );
      return { ok: true, path: selected.filePaths[0], preferences };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "保存加密目录失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.getEncryptionPreferences, async () => {
    try {
      return await readEncryptionPreferences(getEncryptionPreferencesPath(app.getPath("userData")));
    } catch {
      return { inputDir: "", outputDir: "", inputHistory: [], outputHistory: [], lowercaseOutput: false };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.saveEncryptionPreferences, async (_event, patch) => {
    if (typeof patch !== "object" || patch === null || Array.isArray(patch)) return { ok: false, error: "加密目录参数无效" };
    const value = patch as Record<string, unknown>;
    if (Object.keys(value).some((key) => key !== "inputDir" && key !== "outputDir" && key !== "lowercaseOutput")) return { ok: false, error: "加密目录参数无效" };
    if (value.inputDir !== undefined && typeof value.inputDir !== "string") return { ok: false, error: "加密前目录参数无效" };
    if (value.outputDir !== undefined && typeof value.outputDir !== "string") return { ok: false, error: "加密后目录参数无效" };
    if (value.lowercaseOutput !== undefined && typeof value.lowercaseOutput !== "boolean") return { ok: false, error: "小写文件输出参数无效" };
    try {
      const preferences = await saveEncryptionPreferences(
        getEncryptionPreferencesPath(app.getPath("userData")),
        { inputDir: value.inputDir as string | undefined, outputDir: value.outputDir as string | undefined, lowercaseOutput: value.lowercaseOutput as boolean | undefined },
      );
      return { ok: true, preferences };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "保存加密目录失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.cancelEncryption, () => {
    if (encryptionAbortController === undefined) return { ok: false, error: "当前没有正在执行的加密任务" };
    encryptionAbortController.abort();
    return { ok: true };
  });
  registerIpcHandler(policy, IPC_CHANNELS.encryptDirectory, async (_event, inputDir, outputDir, mode, lowercaseOutput) => {
    if (typeof inputDir !== "string" || typeof outputDir !== "string" || !inputDir || !outputDir) {
      return { ok: false, error: "请选择加密前和加密后文件夹目录" };
    }
    if (mode !== "full" && mode !== "incremental") return { ok: false, error: "加密模式无效" };
    if (lowercaseOutput !== undefined && typeof lowercaseOutput !== "boolean") return { ok: false, error: "小写文件输出参数无效" };
    if (encryptionAbortController !== undefined) return { ok: false, error: "已有加密任务正在执行" };
    const controller = new AbortController();
    let latestProgress: EncryptionProgress | undefined;
    encryptionAbortController = controller;
    try {
      const result = await encryptDirectory({
        inputDir,
        outputDir,
        mode: mode as EncryptionMode,
        lowercaseOutput: lowercaseOutput === true,
        encoderPath: getEncryptionEncoderPath(__dirname, app.isPackaged, process.resourcesPath),
        signal: controller.signal,
        onProgress: (progress) => {
          latestProgress = progress;
          for (const window of BrowserWindow.getAllWindows()) window.webContents.send(IPC_CHANNELS.encryptionProgress, progress);
        },
      });
      return { ok: true, ...result };
    } catch (error) {
      if (controller.signal.aborted) {
        return {
          ok: false,
          canceled: true,
          totalFiles: latestProgress?.total ?? 0,
          processedFiles: latestProgress?.processedFiles ?? 0,
          skippedFiles: latestProgress?.skippedFiles ?? 0,
          removedFiles: latestProgress?.removedFiles ?? 0,
        };
      }
      return { ok: false, error: error instanceof Error ? error.message : "加密失败" };
    } finally {
      if (encryptionAbortController === controller) encryptionAbortController = undefined;
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.selectDecryptionDirectory, async (_event, kind) => {
    if (kind !== "input" && kind !== "output") return { ok: false, error: "解密目录类型无效" };
    const preferencesPath = getDecryptionPreferencesPath(app.getPath("userData"));
    const preferences = await readDecryptionPreferences(preferencesPath).catch(() => undefined);
    const defaultPath = kind === "input" ? preferences?.inputDir : preferences?.outputDir;
    const selected = await dialog.showOpenDialog({
      ...(defaultPath ? { defaultPath } : {}),
      properties: kind === "input" ? ["openDirectory"] : ["openDirectory", "createDirectory"],
      title: kind === "input" ? "选择解密目录" : "选择解密输出目录",
    });
    if (selected.canceled || selected.filePaths[0] === undefined) return { ok: false, canceled: true };
    try {
      const nextPreferences = await saveDecryptionPreferences(
        preferencesPath,
        kind === "input" ? { inputDir: selected.filePaths[0] } : { outputDir: selected.filePaths[0] },
      );
      return { ok: true, path: selected.filePaths[0], preferences: nextPreferences };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "保存解密目录失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.getDecryptionPreferences, async () => {
    try {
      return await readDecryptionPreferences(getDecryptionPreferencesPath(app.getPath("userData")));
    } catch {
      return { inputDir: "", outputDir: "", inputHistory: [], outputHistory: [] };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.saveDecryptionPreferences, async (_event, patch) => {
    if (typeof patch !== "object" || patch === null || Array.isArray(patch)) return { ok: false, error: "解密目录参数无效" };
    const value = patch as Record<string, unknown>;
    if (Object.keys(value).some((key) => key !== "inputDir" && key !== "outputDir")) return { ok: false, error: "解密目录参数无效" };
    if (value.inputDir !== undefined && typeof value.inputDir !== "string") return { ok: false, error: "待解密目录参数无效" };
    if (value.outputDir !== undefined && typeof value.outputDir !== "string") return { ok: false, error: "解密输出目录参数无效" };
    try {
      const preferences = await saveDecryptionPreferences(
        getDecryptionPreferencesPath(app.getPath("userData")),
        { inputDir: value.inputDir as string | undefined, outputDir: value.outputDir as string | undefined },
      );
      return { ok: true, preferences };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "保存解密目录失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.decryptDirectory, async (_event, inputDir, outputDir) => {
    if (typeof inputDir !== "string" || typeof outputDir !== "string" || !inputDir || !outputDir) {
      return { ok: false, error: "请选择解密目录和解密输出目录" };
    }
    try {
      const result = await decryptDirectoryTree({
        inputDir,
        outputDir,
        onProgress: (progress) => {
          for (const window of BrowserWindow.getAllWindows()) window.webContents.send(IPC_CHANNELS.decryptionProgress, progress);
        },
      });
      return { ok: true, ...result };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "解密失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.sendRequest, async (_event, payload) => {
    if (!isValidManualRequestConfig(payload)) {
      return { ok: false, error: `Invalid request payload: ${getManualRequestConfigValidationError(payload) ?? "request"}` };
    }
    try {
      const timeoutMs = manager.getConfig().server.timeoutMs;
      const result = await sendManualRequest(
        { ...payload, timeoutMs },
        { tcpBridge: manualTcpBridge },
      );
      let loginSuccess = false;
      let loginValues: Record<string, string> | undefined;
      if (result.body !== undefined) {
        loginValues = extractManualLoginValues(payload.paramsText, result.body);
        if (loginValues !== undefined) {
          manager.mergeLocalValues(loginValues);
          loginSuccess = true;
        }
      }
      manager.recordLog(createManualRequestLogEntry(payload, result));

      let testIdCard: Awaited<ReturnType<typeof sendTestIdCardCustomerRequest>> | undefined;
      if (payload.generateTestIdCard === true && loginSuccess && isTestIdCardLoginRequest(payload.paramsText) && loginValues !== undefined) {
        testIdCard = await sendTestIdCardCustomerRequest(payload, result.body ?? "", loginValues, timeoutMs);
      }
      if (testIdCard !== undefined) return { ok: true, ...result, loginSuccess, testIdCard };
      return { ok: true, ...result, loginSuccess };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "请求失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.compareRequests, async (_event, payload) => {
    if (!isValidResponseCompareRequest(payload)) {
      return { ok: false, error: `Invalid comparison payload: ${getResponseCompareRequestValidationError(payload) ?? "request"}` };
    }
    try {
      const timeoutMs = Math.max(1, Math.min(manager.getConfig().server.timeoutMs || 30_000, 120_000));
      return await runResponseComparison({
        aAddress: payload.aAddress,
        bAddress: payload.bAddress,
        paramsText: payload.paramsText,
        timeoutMs,
        dependencies: { tcpBridge: manualTcpBridge },
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "响应对比失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.testMock, async (_event, payload) => {
    if (!isValidMockTestRequest(payload)) {
      return { ok: false, error: `Mock 测试参数无效：${getMockTestRequestValidationError(payload) ?? "unknown field"}` };
    }
    const status = manager.status();
    if (status.state !== "running") return { ok: false, error: "请先启动当前环境的代理" };
    const config = manager.getConfig();
    return runLocalMockTest({
      bindHost: config.server.bindHost,
      port: config.server.port,
      timeoutMs: Math.max(1, Math.min(config.server.timeoutMs || 10_000, 30_000)),
      request: payload,
    });
  });
  registerIpcHandler(policy, IPC_CHANNELS.localServiceStatus, () => manager.getLocalServiceStatus());
  registerIpcHandler(policy, IPC_CHANNELS.localServiceReload, async () => {
    try {
      return await manager.reloadLocalService();
    } catch (error) {
      const localService = manager.getConfig().localService;
      return {
        enabled: localService?.enabled === true,
        routeAddress: localService?.routeAddress ?? "",
        ...(localService?.routeAddress.trim() ? {} : { routeError: "路由地址未配置" }),
        h5jy: { configured: false, modulusCount: 0, privateKeyCount: 0, error: error instanceof Error ? error.message : "本地服务器重载失败" },
        pswCode: { configured: false, error: error instanceof Error ? error.message : "本地服务器重载失败" },
      };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.localServiceStart, () => manager.startLocalService());
  registerIpcHandler(policy, IPC_CHANNELS.localServiceStop, () => manager.stopLocalService());
  registerIpcHandler(policy, IPC_CHANNELS.localServiceSelectDirectory, async () => {
    const defaultPath = await getExistingDirectoryPath(manager.getConfig().localService?.encryptionDirectory);
    const selected = await dialog.showOpenDialog({
      ...(defaultPath ? { defaultPath } : {}),
      properties: ["openDirectory", "createDirectory"],
      title: "选择本地服务器加密目录",
    });
    if (selected.canceled || selected.filePaths[0] === undefined) return { ok: false, canceled: true };
    return { ok: true, path: selected.filePaths[0] };
  });
  registerIpcHandler(policy, IPC_CHANNELS.localServiceDisconnect, (_event, id) => {
    if (typeof id !== "string" || id.length === 0) throw new Error("连接参数无效");
    return manager.disconnectLocalServiceConnection(id);
  });
  registerIpcHandler(policy, IPC_CHANNELS.localServiceClearLogs, () => manager.clearLocalServiceLogs());
  registerIpcHandler(policy, IPC_CHANNELS.localServiceTest, async (_event, payload) => {
    if (!isValidLocalServiceTestRequest(payload)) {
      return { ok: false, error: `本地服务器测试参数无效：${getLocalServiceTestRequestValidationError(payload) ?? "unknown field"}` };
    }
    try {
      return await manager.testLocalService(payload);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "本地服务器测试失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.copyMockRules, async (_event, sourceInstanceId, targetInstanceIds) => {
    if (typeof sourceInstanceId !== "string" || sourceInstanceId.length === 0) return { ok: false, error: "源环境参数无效" };
    if (!Array.isArray(targetInstanceIds) || targetInstanceIds.length === 0) return { ok: false, error: "请选择目标环境" };
    if (!isNonEmptyStringArray(targetInstanceIds)) return { ok: false, error: "目标环境参数无效" };
    if (new Set(targetInstanceIds).size !== targetInstanceIds.length) return { ok: false, error: "目标环境不能重复" };
    if (targetInstanceIds.length > manager.list().length) return { ok: false, error: "目标环境数量无效" };
    try {
      return await manager.copyMockRules(sourceInstanceId, targetInstanceIds);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "复制 Mock 数据失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.start, (_event, id) => {
    if (updateInstallInProgress) throw new Error("更新安装中，请稍候");
    if (id !== undefined && (typeof id !== "string" || id.length === 0)) throw new Error("代理实例参数无效");
    return updateLifecycle.trackStart(() => manager.start(id));
  });
  registerIpcHandler(policy, IPC_CHANNELS.stop, (_event, id) => {
    if (id !== undefined && (typeof id !== "string" || id.length === 0)) throw new Error("代理实例参数无效");
    return manager.stop(id);
  });
  registerIpcHandler(policy, IPC_CHANNELS.startAll, async () => {
    if (updateInstallInProgress) return { ok: false, error: "更新安装中，请稍候" };
    try {
      await updateLifecycle.trackStart(() => manager.startAll());
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "一键开启失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.stopAll, async () => {
    try {
      await manager.stopAll();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "一键关闭失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.status, () => {
    if (smokeMode) {
      console.log("forwarder-ready");
      setTimeout(() => app.quit(), 0);
    }
    return manager.status();
  });
  registerIpcHandler(policy, IPC_CHANNELS.logs, (): LogEntry[] => manager.getLogs());
  // 外部输入必须重新校验，非法 revision 回退到 0 以触发一次完整同步。
  registerIpcHandler(policy, IPC_CHANNELS.logUpdates, (_event, revision: unknown) => {
    const cursor = typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
    return manager.getLogsAfter(cursor);
  });
  registerIpcHandler(policy, IPC_CHANNELS.clearLogs, () => {
    try {
      manager.clearLogs();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "日志清空失败" };
    }
  });
  registerIpcHandler(policy, IPC_CHANNELS.trackUsageEvent, (_event, input) => {
    const event = createUsageFeatureEvent(input);
    if (event === undefined || !app.isPackaged || smokeMode) return false;
    void trackUsageEvent({
      ...getUsageAnalyticsConfig(),
      userDataPath: app.getPath("userData"),
      isPackaged: app.isPackaged,
      isSmokeMode: smokeMode,
      event,
      appVersion: app.getVersion(),
      locale: app.getLocale(),
    });
    return true;
  });
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry.length > 0);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((entry) => typeof entry === "string");
}

async function loadService(): Promise<void> {
  const filePath = path.join(app.getPath("userData"), "config.json");
  configStore = new ConfigStore(filePath);
  workspaceStore = new ProxyWorkspaceStore(path.join(app.getPath("userData"), "proxy-instances.json"));
  const workspace = await workspaceStore.load(async () => {
    let config: AppConfig;
    try {
      config = await configStore.load();
    } catch (error) {
      if ((error as { cause?: { code?: string } }).cause?.code !== "ENOENT") throw error;
      config = createDefaultConfig();
      await configStore.save(config);
    }
    if (config.cache.rootDir === "") {
      config.cache.rootDir = path.join(app.getPath("userData"), "cache", "default");
    }
    return config;
  });
  manager = new ForwardingServiceManager({
    workspace,
    workspaceStore,
    defaultCacheRoot: path.join(app.getPath("userData"), "cache"),
    localServiceConfigDirectory: getLocalServiceConfigDirectory(__dirname, app.isPackaged, process.resourcesPath),
  });
  manualTcpBridge = new ManualTcpRequestBridge(manager.getTztCodec());
  if (manager.getConfig().localService?.enabled === true) {
    await manager.startLocalService().catch(() => undefined);
  }
}

function getCurrentUpdateState(): UpdateState {
  return updateService?.getState() ?? { state: "idle", currentVersion: app.getVersion() };
}

async function stopAllForUpdate(): Promise<{ ok: boolean; error?: string }> {
  updateInstallInProgress = true;
  updateLifecycle.beginInstall();
  try {
    await updateLifecycle.waitForStarts();
    await manager.stopAll();
    if (!manager.list().every((instance) => instance.status.state === "stopped")) {
      updateInstallInProgress = false;
      updateLifecycle.endInstall();
      return { ok: false, error: "代理未完全停止" };
    }
    return { ok: true };
  } catch (error) {
    updateInstallInProgress = false;
    updateLifecycle.endInstall();
    return { ok: false, error: error instanceof Error ? error.message : "停止代理失败" };
  }
}

function initializeUpdateService(): void {
  const manualInstall = process.platform === "darwin";
  const updater = app.isPackaged && !smokeMode
    ? manualInstall
      ? createMacManualUpdateAdapter({
          currentVersion: app.getVersion(),
          architecture: process.arch === "arm64" ? "arm64" : "x64",
          manifestUrl: macUpdateUrls.manifestUrl,
          downloadBaseUrl: macUpdateUrls.downloadBaseUrl,
          downloadDirectory: app.getPath("downloads"),
          fetchImpl: (input, init) => net.fetch(input, init),
          openPath: (filePath) => shell.openPath(filePath),
        })
      : createElectronUpdateAdapter()
    : undefined;
  updateService = createUpdateService({
    currentVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    isSmokeMode: smokeMode,
    installMode: manualInstall ? "manual" : "automatic",
    updater,
    stopAll: stopAllForUpdate,
    onInstallStateChange: (installing) => {
      updateInstallInProgress = installing;
      if (installing) updateLifecycle.beginInstall();
      else updateLifecycle.endInstall();
    },
    publish: (state: UpdateState) => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send(IPC_CHANNELS.updateState, state);
    },
  });
}

function createWindow(policy: RendererSecurityPolicy): void {
  const window = new BrowserWindow({
    width: 1200,
    height: 760,
    minWidth: 960,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: getPreloadPath(__dirname),
    },
  });

  window.webContents.on("will-navigate", (event, url) => {
    if (!policy.shouldAllowNavigation(url)) {
      event.preventDefault();
    }
  });
  window.webContents.setWindowOpenHandler(({ url }) => policy.windowOpenDecision(url));

  if (app.isPackaged || smokeMode) {
    void window.loadFile(getRendererIndexPath(__dirname));
  } else {
    void window.loadURL(process.env.VITE_DEV_SERVER_URL ?? "http://localhost:5173");
  }
}

const rendererSecurityPolicy = createRendererSecurityPolicy({
  mode: app.isPackaged || smokeMode ? "production" : "development",
  devServerUrl: process.env.VITE_DEV_SERVER_URL ?? "http://localhost:5173",
  rendererFilePath: getRendererIndexPath(__dirname),
});

app.whenReady().then(() => {
  void loadService().then(() => {
    initializeUpdateService();
    registerIpcHandlers(rendererSecurityPolicy);
    createWindow(rendererSecurityPolicy);
    void updateService?.startBackgroundCheck();
    void trackAppLaunch({
      ...getUsageAnalyticsConfig(),
      userDataPath: app.getPath("userData"),
      isPackaged: app.isPackaged,
      isSmokeMode: smokeMode,
      appVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      osVersion: process.getSystemVersion(),
      locale: app.getLocale(),
    });
  }).catch((error) => {
    dialog.showErrorBox("Local Forwarder", error instanceof Error ? error.message : "could not load configuration");
    app.quit();
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow(rendererSecurityPolicy);
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", (event) => {
  updateService?.dispose();
  if (quitting) return;
  quitting = true;
  event.preventDefault();
  void (async () => {
    await manualTcpBridge?.close().catch(() => undefined);
    await manager?.close().catch(() => undefined);
  })().finally(() => app.quit());
});
