import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AppConfig, LocalServerStatus, LocalServiceStatus, LocalServiceTestRequest, LocalServiceTestResponse, LogEntry, LogUpdate, RuntimeStatus } from "../../shared/contracts";
import { getAppConfigValidationError, isValidAppConfig } from "../../shared/validation";
import { FileCache } from "../cache/file-cache";
import { HttpProxy, type HttpProxyAddress, type HttpProxyOptions, type HttpProxyStats, type TcpBridgeLike } from "../http/http-proxy";
import { LocalServer, type LocalServerOptions } from "../local-service/local-server";
import { LocalService } from "../local-service/local-service";
import { TcpBridgePool } from "../tcp/tcp-bridge";
import { createTztCodec, type TztCodec } from "../tcp/tzt-codec";
import { isAutoRecoverablePort, recoverOccupiedPort } from "./port-recovery";

/** 日志窗口最多保留 1000 条，避免短日志无限增长。 */
const MAX_LOG_ENTRIES = 1000;
/** 日志窗口估算内存上限为 32 MiB，避免少量大响应占满主进程内存。 */
const MAX_LOG_BUFFER_BYTES = 32 * 1024 * 1024;

/** 日志缓冲区记录版本和估算字节数，用于增量读取与有界淘汰。 */
interface BufferedLogEntry {
  entry: LogEntry;
  revision: number;
  bytes: number;
}

/** 统计日志中会跨 IPC/内存保留的主要文本字段，作为 32 MiB 窗口的淘汰依据。 */
function logEntryBytes(entry: LogEntry): number {
  return Buffer.byteLength(entry.message, "utf8")
    + Buffer.byteLength(entry.requestParams ?? "", "utf8")
    + Buffer.byteLength(entry.responseData ?? "", "utf8");
}

interface HttpRuntime extends TcpBridgeLike {
  start(): Promise<HttpProxyAddress>;
  stop(): Promise<void>;
  getStats(): HttpProxyStats;
  getValues(): { localValues: Record<string, string>; mapValues: Record<string, string>; fileValues: Record<string, string> };
  setFileValue(filename: string, value: string): void;
  deleteFileValue(filename: string): void;
  clearFileValues?(): void;
  setMapValues?(values: Record<string, string>): void;
  setMockRules?(rules: NonNullable<AppConfig["mockRules"]>): void;
}

interface LocalServerRuntime {
  start(): Promise<LocalServerStatus>;
  stop(): Promise<LocalServerStatus>;
  status(): LocalServerStatus;
  clearLogs(): LocalServerStatus;
  disconnectConnection(id: string): LocalServerStatus;
}

export interface ForwardingServiceOptions {
  config: AppConfig;
  configStore?: { save(config: AppConfig): Promise<void> };
  onLoginValuesChanged?: (values: Record<string, string>) => void;
  codec?: TztCodec;
  httpFactory?: (options: HttpProxyOptions) => HttpRuntime;
  tcpFactory?: (options: ConstructorParameters<typeof TcpBridgePool>[0]) => TcpBridgeLike & { close(): Promise<void>; getConnectionCount?: () => number };
  cacheFactory?: (options: { rootDir: string }) => Pick<FileCache, "close" | "getOrDownload" | "remove">;
  recoverOccupiedPort?: (port: number) => Promise<void>;
  /** 内置 H5JY.ini / PSWCode.ini 所在目录。 */
  localServiceConfigDirectory?: string;
  /** 本地服务器工厂；测试可替换，生产默认监听 0.0.0.0:7778。 */
  localServerFactory?: (options: LocalServerOptions) => LocalServerRuntime;
}

function cloneConfig(config: AppConfig): AppConfig {
  return JSON.parse(JSON.stringify(config)) as AppConfig;
}

function withoutHotConfig(config: AppConfig): AppConfig {
  const runtimeConfig = cloneConfig(config);
  delete runtimeConfig.request;
  delete runtimeConfig.mockRules;
  delete runtimeConfig.localService;
  return runtimeConfig;
}

export class ForwardingService {
  private config: AppConfig;
  private readonly configStore?: { save(config: AppConfig): Promise<void> };
  private readonly onLoginValuesChanged?: (values: Record<string, string>) => void;
  private readonly httpFactory: (options: HttpProxyOptions) => HttpRuntime;
  private readonly tcpFactory: NonNullable<ForwardingServiceOptions["tcpFactory"]>;
  private readonly cacheFactory: NonNullable<ForwardingServiceOptions["cacheFactory"]>;
  private readonly recoverOccupiedPort: NonNullable<ForwardingServiceOptions["recoverOccupiedPort"]>;
  private readonly injectedCodec: TztCodec | undefined;
  private readonly localService: LocalService;
  private readonly localServer: LocalServerRuntime;
  private http: HttpRuntime | undefined;
  private tcp: (TcpBridgeLike & { close(): Promise<void>; getConnectionCount?: () => number }) | undefined;
  private codec: TztCodec | undefined;
  private cache: Pick<FileCache, "close" | "getOrDownload" | "remove"> | undefined;
  private state: RuntimeStatus["state"] = "stopped";
  private error: string | undefined;
  /** 只保留最近窗口；每项携带 revision，便于返回不重复的增量。 */
  private readonly logBuffer: BufferedLogEntry[] = [];
  /** 当前日志窗口的估算字节数，与 logBuffer 的增删保持同步。 */
  private logBufferBytes = 0;
  /** 单调递增的日志版本；即使缓冲区淘汰旧项也不会回退。 */
  private logRevision = 0;
  /** 缓冲区中最旧可用版本；客户端游标低于该值时必须完整重置。 */
  private logFloorRevision = 0;
  private configSaveQueue: Promise<void> = Promise.resolve();
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private address: HttpProxyAddress | undefined;

  public constructor(options: ForwardingServiceOptions) {
    this.config = cloneConfig(options.config);
    this.configStore = options.configStore;
    this.onLoginValuesChanged = options.onLoginValuesChanged;
    this.httpFactory = options.httpFactory ?? ((httpOptions) => new HttpProxy(httpOptions) as unknown as HttpRuntime);
    this.tcpFactory = options.tcpFactory ?? ((tcpOptions) => new TcpBridgePool(tcpOptions));
    this.cacheFactory = options.cacheFactory ?? ((cacheOptions) => new FileCache(cacheOptions));
    this.recoverOccupiedPort = options.recoverOccupiedPort ?? recoverOccupiedPort;
    this.injectedCodec = options.codec;
    this.localService = new LocalService(this.config.localService, {
      configDirectory: options.localServiceConfigDirectory,
    });
    const localServerOptions: LocalServerOptions = {
      localService: this.localService,
      onLog: (entry) => this.appendLogEntry(entry),
      onLoginValuesChanged: (values) => this.onLoginValuesChanged?.(values),
    };
    this.localServer = options.localServerFactory?.(localServerOptions) ?? new LocalServer(localServerOptions);
  }

  public async start(): Promise<RuntimeStatus> {
    return this.enqueueLifecycle(() => this.startInternal());
  }

  private async startInternal(): Promise<RuntimeStatus> {
    if (this.state === "running" || this.state === "starting") return this.status();
    const validationError = getAppConfigValidationError(this.config);
    if (validationError !== undefined || !isValidAppConfig(this.config)) {
      this.state = "error";
      this.error = `Invalid configuration: ${validationError ?? "unknown field"}`;
      this.appendLog("error", this.error);
      throw new Error(this.error);
    }
    this.state = "starting";
    this.error = undefined;
    const created: Array<() => Promise<void>> = [];
    try {
      // 本地服务配置缺失或密钥错误只影响本地拦截能力，不能让代理启动失败。
      await this.localService.reload().catch(() => undefined);
      const rootDir = this.config.cache.rootDir || path.join(os.tmpdir(), "local-forwarder-cache");
      this.cache = this.cacheFactory({ rootDir });
      created.push(async () => { await this.cache?.close(); this.cache = undefined; });
      this.codec = this.injectedCodec ?? createTztCodec();
      const codec = this.codec;
      created.push(async () => {
        if (this.injectedCodec === undefined) await codec.close?.();
        if (this.codec === codec) this.codec = undefined;
      });
      this.tcp = this.tcpFactory({ connectTimeoutMs: this.config.server.timeoutMs, requestTimeoutMs: this.config.server.timeoutMs, codec });
      created.push(async () => { await this.tcp?.close(); this.tcp = undefined; });
      this.http = this.httpFactory({
        bindHost: this.config.server.bindHost,
        port: this.config.server.port,
        timeoutMs: this.config.server.timeoutMs,
        projectPath: this.config.projectPath,
        rules: this.config.httpRules,
        mockRules: this.config.mockRules,
        localValues: this.config.localValues,
        mapValues: this.config.mapValues,
        fileValues: Object.fromEntries(Object.entries(this.config.legacy?.files ?? {}).filter(([, value]) => typeof value === "string")) as Record<string, string>,
        accounts: this.config.accounts,
        tcpTargets: this.config.tcpTargets,
        tcpBridge: this.tcp,
        localService: this.localService,
        cache: this.cache,
        cacheConfig: this.config.cache,
        cacheCodec: this.config.cache.decryptEnabled ? codec : undefined,
        onLog: (entry) => this.appendLogEntry(entry),
        onLoginValuesChanged: (values) => this.onLoginValuesChanged?.(values),
      });
      created.push(async () => { await this.http?.stop(); this.http = undefined; });
      this.address = await this.startHttpWithRecovery(this.http);
      this.state = "running";
      this.appendLog("info", `Forwarding service started on ${this.address.host}:${this.address.port}`);
      return this.status();
    } catch (error) {
      this.state = "error";
      this.error = error instanceof Error ? error.message : "service start failed";
      this.appendLog("error", this.error);
      for (const cleanup of created.reverse()) await cleanup().catch(() => undefined);
      this.address = undefined;
      throw error;
    }
  }

  private async startHttpWithRecovery(http: HttpRuntime): Promise<HttpProxyAddress> {
    try {
      return await http.start();
    } catch (error) {
      if (!isAddressInUse(error) || !isAutoRecoverablePort(this.config.server.port)) throw error;
      await this.recoverOccupiedPort(this.config.server.port);
      return http.start();
    }
  }

  public async stop(): Promise<RuntimeStatus> {
    return this.enqueueLifecycle(() => this.stopInternal());
  }

  private async stopInternal(): Promise<RuntimeStatus> {
    if (this.state === "stopped") return this.status();
    this.state = "stopping";
    await this.http?.stop().catch(() => undefined);
    this.http = undefined;
    await this.tcp?.close().catch(() => undefined);
    this.tcp = undefined;
    if (this.injectedCodec === undefined) {
      try {
        await this.codec?.close?.();
      } catch {
      }
    }
    this.codec = undefined;
    await this.cache?.close().catch(() => undefined);
    this.cache = undefined;
    this.address = undefined;
    this.state = "stopped";
    this.error = undefined;
    return this.status();
  }

  private enqueueLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycleQueue.then(operation, operation);
    this.lifecycleQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  public status(): RuntimeStatus {
    const stats = this.http?.getStats();
    return {
      state: this.state,
      requestCount: stats?.requestCount ?? 0,
      tcpConnections: this.tcp?.getConnectionCount?.() ?? stats?.tcpConnections ?? 0,
      error: this.error,
    };
  }

  public getConfig(): AppConfig {
    if (this.http !== undefined) {
      const values = this.http.getValues();
      this.config.localValues = values.localValues;
      this.config.mapValues = values.mapValues;
      if (this.config.legacy !== undefined) this.config.legacy.files = values.fileValues;
    }
    return cloneConfig(this.config);
  }

  public getMapValues(): Record<string, string> {
    return { ...(this.http?.getValues().mapValues ?? this.config.mapValues) };
  }

  public getFileValues(): Record<string, string> {
    const active = this.http?.getValues().fileValues;
    if (active !== undefined) return { ...active };
    return Object.fromEntries(Object.entries(this.config.legacy?.files ?? {}).filter(([, value]) => typeof value === "string")) as Record<string, string>;
  }

  public deleteFileValue(filename: string): void {
    if (this.http !== undefined) {
      this.http.deleteFileValue(filename);
      return;
    }
    const files = this.config.legacy?.files;
    if (files === undefined) return;
    const wanted = filename.toUpperCase();
    for (const key of Object.keys(files)) {
      if (key.toUpperCase() === wanted) delete files[key];
    }
  }

  public setFileValue(filename: string, value: string): void {
    const normalized = filename.toUpperCase();
    if (this.http !== undefined) {
      this.http.setFileValue(filename, value);
      return;
    }
    const legacy = this.config.legacy ?? { files: {}, extra: {} };
    const files = { ...legacy.files };
    for (const key of Object.keys(files)) {
      if (key.toUpperCase() === normalized) delete files[key];
    }
    files[normalized] = value;
    this.config.legacy = { ...legacy, files };
  }

  public clearFileValues(): void {
    if (this.http !== undefined) {
      this.http.clearFileValues?.();
      return;
    }
    const legacy = this.config.legacy ?? { files: {}, extra: {} };
    const files = { ...legacy.files };
    for (const key of Object.keys(files)) {
      if (typeof files[key] === "string") delete files[key];
    }
    this.config.legacy = { ...legacy, files };
  }

  public setMapValues(values: Record<string, string>): void {
    this.config.mapValues = { ...values };
    this.http?.setMapValues?.(values);
  }

  public async saveConfig(config: AppConfig): Promise<void> {
    if (!isValidAppConfig(config)) throw new Error(`Invalid configuration: ${getAppConfigValidationError(config) ?? "unknown field"}`);
    if (this.state === "running" && !isDeepStrictEqual(withoutHotConfig(this.config), withoutHotConfig(config))) {
      throw new Error("stop the service before changing configuration");
    }
    const previous = this.config;
    const localServerWasRunning = this.localServer.status().state === "running";
    const localServiceChanged = !isDeepStrictEqual(previous.localService, config.localService);
    if (localServerWasRunning && localServiceChanged) await this.localServer.stop();
    this.config = cloneConfig(config);
    this.http?.setMockRules?.(this.config.mockRules ?? []);
    try {
      await this.configStore?.save(this.config);
      await this.localService.configure(this.config.localService);
    } catch (error) {
      this.config = previous;
      this.http?.setMockRules?.(previous.mockRules ?? []);
      await this.localService.configure(previous.localService).catch(() => undefined);
      if (localServerWasRunning && localServiceChanged && previous.localService?.enabled === true) await this.localServer.start();
      throw error;
    }
    if (localServerWasRunning && localServiceChanged && this.config.localService?.enabled === true) await this.localServer.start();
  }

  public getLocalServiceStatus(): LocalServiceStatus {
    return { ...this.localService.status(), server: this.localServer.status() };
  }

  public async reloadLocalService(): Promise<LocalServiceStatus> {
    const status = await this.localService.reload();
    return { ...status, server: this.localServer.status() };
  }

  public async startLocalService(): Promise<LocalServiceStatus> {
    const server = await this.localServer.start();
    return { ...this.localService.status(), server };
  }

  public async stopLocalService(): Promise<LocalServiceStatus> {
    const server = await this.localServer.stop();
    return { ...this.localService.status(), server };
  }

  public clearLocalServiceLogs(): LocalServiceStatus {
    return { ...this.localService.status(), server: this.localServer.clearLogs() };
  }

  public disconnectLocalServiceConnection(id: string): LocalServiceStatus {
    return { ...this.localService.status(), server: this.localServer.disconnectConnection(id) };
  }

  public async testLocalService(request: LocalServiceTestRequest): Promise<LocalServiceTestResponse> {
    return this.localService.test(request);
  }

  public mergeLocalValues(values: Record<string, string>): void {
    const activeValues = this.http?.getValues().localValues;
    const current = activeValues ?? this.config.localValues;
    const merged = { ...current, ...values };
    if (activeValues !== undefined) Object.assign(activeValues, values);
    this.persistLocalValues(merged);
  }

  public setRuntimeValues(values: Record<string, string>): void {
    this.config.localValues = { ...values };
    const activeValues = this.http?.getValues().localValues;
    if (activeValues !== undefined) {
      for (const key of Object.keys(activeValues)) delete activeValues[key];
      Object.assign(activeValues, values);
    }
  }

  /** 返回当前保留窗口的浅拷贝，调用方不能修改内部日志对象。 */
  public getLogs(): LogEntry[] {
    return this.logBuffer.map(({ entry }) => ({ ...entry }));
  }

  /**
   * 按客户端游标返回日志增量。
   * 游标为 0、落后于淘汰边界或超前于当前版本时返回完整窗口并要求 reset。
   */
  public getLogsAfter(revision: number): LogUpdate {
    const cursor = Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
    // 关闭日志后 revision 会前移；旧游标不能假设缓冲区仍包含连续历史。
    const reset = cursor === 0 || cursor < this.logFloorRevision || cursor > this.logRevision;
    const entries = this.logBuffer
      .filter((record) => reset || record.revision > cursor)
      .map(({ entry }) => ({ ...entry }));
    return { revision: this.logRevision, entries, reset };
  }

  /** 清空窗口并推进版本，让所有既有客户端游标在下一次读取时整体重置。 */
  public clearLogs(): void {
    this.logBuffer.length = 0;
    this.logBufferBytes = 0;
    this.logRevision += 1;
    this.logFloorRevision = this.logRevision;
  }

  public recordLog(entry: LogEntry): void {
    this.appendLogEntry({ ...entry });
  }

  private appendLog(level: LogEntry["level"], message: string): void {
    this.appendLogEntry({ timestamp: new Date().toISOString(), level, message });
  }

  /** 追加一条日志，并按条数和字节上限淘汰最旧记录。 */
  private appendLogEntry(entry: LogEntry): void {
    if (entry.requestType === undefined) return;
    if (!this.config.server.loggingEnabled && entry.level !== "error") return;
    this.logRevision += 1;
    const bytes = logEntryBytes(entry);
    this.logBuffer.push({ entry, revision: this.logRevision, bytes });
    this.logBufferBytes += bytes;
    // 先推进 floor 再删除，保证客户端能判断自己的游标是否已失效。
    while (this.logBuffer.length > MAX_LOG_ENTRIES || this.logBufferBytes > MAX_LOG_BUFFER_BYTES) {
      const removed = this.logBuffer.shift();
      if (removed === undefined) break;
      this.logBufferBytes -= removed.bytes;
      this.logFloorRevision = removed.revision;
    }
  }

  private persistLocalValues(values: Record<string, string>): void {
    this.config.localValues = { ...values };
    if (this.configStore === undefined) return;
    const snapshot = cloneConfig(this.config);
    this.configSaveQueue = this.configSaveQueue
      .then(() => this.configStore?.save(snapshot))
      .catch((error) => this.appendLog("error", error instanceof Error ? error.message : "login cache save failed"));
  }
}

function isAddressInUse(error: unknown): boolean {
  return (error as { code?: string }).code === "EADDRINUSE";
}
