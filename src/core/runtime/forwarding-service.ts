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
/** 运行配置连续保存后的重启合并窗口，避免多个输入框失焦触发多次停启。 */
const DEFAULT_CONFIG_RESTART_DELAY_MS = 700;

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
  /** 注入当前实例最新 Mock 规则；旧实现可省略，本地服务器会保留启动时的规则。 */
  setMockRules?(rules: NonNullable<AppConfig["mockRules"]>): void;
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
  /** 运行配置保存后的重启合并窗口（毫秒）；默认 700ms，测试可设为 0 立即执行。 */
  configRestartDelayMs?: number;
}

/**
 * 深拷贝配置或配置片段，避免保存、启动与回滚之间共享可变引用。
 *
 * @param value 待复制的配置值。
 * @returns 与输入结构完全独立的新对象。
 */
function cloneConfig<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * 提取只有重启主代理才能生效的运行配置。
 *
 * 手动请求、Mock、本地服务器以及纯界面字段可以热更新或与监听器无关；
 * 从副本中剔除它们后，剩余部分完全一致即可判定无需重启。
 *
 * @param config 待比较的完整代理配置。
 * @returns 仅包含监听、路由、账号和缓存等启动期依赖的配置副本。
 */
function runtimeConfigForRestart(config: AppConfig): AppConfig {
  const runtimeConfig = cloneConfig(config);
  delete runtimeConfig.request;
  delete runtimeConfig.mockRules;
  delete runtimeConfig.localService;
  delete runtimeConfig.stringTool;
  delete runtimeConfig.forwardingAddressHistory;
  delete runtimeConfig.localText;
  // 登录缓存与映射值在 HttpProxy 内可变，且每次启动都会重新注入；清空后比较可避免无意义重启。
  runtimeConfig.localValues = {};
  runtimeConfig.mapValues = {};
  // 文件缓存通过 setFileValue/deleteFileValue 热更新；legacy.extra 只是导入兼容数据，统一置空后不参与重启判断。
  runtimeConfig.legacy = { files: {}, extra: {} };
  return runtimeConfig;
}

/**
 * 在新配置上恢复上一次成功运行的启动期字段。
 *
 * 重启新配置失败时，请求模板、Mock 和本地服务器等已保存的热配置应继续保留，
 * 仅把主代理无法启动的字段恢复为旧值，避免一次端口冲突导致其他编辑丢失。
 *
 * @param latest 保存后包含最新热配置的完整配置。
 * @param running 上一次成功启动时的完整配置。
 * @returns 保留最新热配置并恢复旧运行字段的新配置对象。
 */
function restoreRuntimeConfig(latest: AppConfig, running: AppConfig): AppConfig {
  const restored = cloneConfig(latest);
  restored.server = cloneConfig(running.server);
  restored.projectPath = running.projectPath;
  restored.httpRules = cloneConfig(running.httpRules);
  restored.tcpTargets = cloneConfig(running.tcpTargets);
  restored.accounts = cloneConfig(running.accounts);
  restored.cache = cloneConfig(running.cache);
  // 文件缓存属于热数据，回滚时保留最新值，避免撤销用户刚写入的下载内容。
  return restored;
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
  /** 串行化配置保存，避免多个输入框失焦时并发覆盖同一份配置快照。 */
  private configMutationQueue: Promise<void> = Promise.resolve();
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private address: HttpProxyAddress | undefined;
  /** 运行配置变化后的延迟重启定时器；新保存会重置该窗口。 */
  private configRestartTimer: ReturnType<typeof setTimeout> | undefined;
  /** 重启请求版本；定时器只有持有最新版本时才允许执行。 */
  private configRestartRevision = 0;
  /** 当前监听器实际使用的配置快照，用于判断是否真的需要重启以及失败回滚。 */
  private lastRunningConfig: AppConfig | undefined;
  private readonly configRestartDelayMs: number;

  public constructor(options: ForwardingServiceOptions) {
    this.config = cloneConfig(options.config);
    this.configStore = options.configStore;
    this.onLoginValuesChanged = options.onLoginValuesChanged;
    this.httpFactory = options.httpFactory ?? ((httpOptions) => new HttpProxy(httpOptions) as unknown as HttpRuntime);
    this.tcpFactory = options.tcpFactory ?? ((tcpOptions) => new TcpBridgePool(tcpOptions));
    this.cacheFactory = options.cacheFactory ?? ((cacheOptions) => new FileCache(cacheOptions));
    this.recoverOccupiedPort = options.recoverOccupiedPort ?? recoverOccupiedPort;
    this.injectedCodec = options.codec;
    // 非法或负数窗口回退到默认值，避免测试注入或外部调用产生不可预期的定时行为。
    const restartDelay = options.configRestartDelayMs ?? DEFAULT_CONFIG_RESTART_DELAY_MS;
    this.configRestartDelayMs = Number.isFinite(restartDelay) ? Math.max(0, restartDelay) : DEFAULT_CONFIG_RESTART_DELAY_MS;
    this.localService = new LocalService(this.config.localService, {
      configDirectory: options.localServiceConfigDirectory,
    });
    const localServerOptions: LocalServerOptions = {
      localService: this.localService,
      mockRules: this.config.mockRules ?? [],
      onLog: (entry) => this.appendLogEntry(entry),
      onLoginValuesChanged: (values) => this.onLoginValuesChanged?.(values),
    };
    this.localServer = options.localServerFactory?.(localServerOptions) ?? new LocalServer(localServerOptions);
  }

  public async start(): Promise<RuntimeStatus> {
    return this.enqueueLifecycle(() => this.startInternal(this.config));
  }

  /**
   * 使用指定配置启动主代理、TCP 池和缓存。
   *
   * @param config 本次启动使用的完整配置快照；调用方在启动过程中修改当前配置时，
   * 该快照保持不变，避免一次启动混用新旧监听参数。
   * @returns 启动完成后的运行状态。
   * @throws 配置无效或任意监听资源启动失败时抛出原始错误，并进入 error 状态。
   */
  private async startInternal(config: AppConfig): Promise<RuntimeStatus> {
    if (this.state === "running" || this.state === "starting") return this.status();
    // 启动前再次校验快照，防止自动重启期间传入的配置绕过 IPC 层校验。
    const startingConfig = cloneConfig(config);
    const validationError = getAppConfigValidationError(startingConfig);
    if (validationError !== undefined || !isValidAppConfig(startingConfig)) {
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
      const rootDir = startingConfig.cache.rootDir || path.join(os.tmpdir(), "local-forwarder-cache");
      this.cache = this.cacheFactory({ rootDir });
      created.push(async () => { await this.cache?.close(); this.cache = undefined; });
      this.codec = this.injectedCodec ?? createTztCodec();
      const codec = this.codec;
      created.push(async () => {
        if (this.injectedCodec === undefined) await codec.close?.();
        if (this.codec === codec) this.codec = undefined;
      });
      this.tcp = this.tcpFactory({ connectTimeoutMs: startingConfig.server.timeoutMs, requestTimeoutMs: startingConfig.server.timeoutMs, codec });
      created.push(async () => { await this.tcp?.close(); this.tcp = undefined; });
      this.http = this.httpFactory({
        bindHost: startingConfig.server.bindHost,
        port: startingConfig.server.port,
        timeoutMs: startingConfig.server.timeoutMs,
        projectPath: startingConfig.projectPath,
        rules: startingConfig.httpRules,
        mockRules: startingConfig.mockRules,
        localValues: startingConfig.localValues,
        mapValues: startingConfig.mapValues,
        fileValues: Object.fromEntries(Object.entries(startingConfig.legacy?.files ?? {}).filter(([, value]) => typeof value === "string")) as Record<string, string>,
        accounts: startingConfig.accounts,
        tcpTargets: startingConfig.tcpTargets,
        tcpBridge: this.tcp,
        localService: this.localService,
        cache: this.cache,
        cacheConfig: startingConfig.cache,
        cacheCodec: startingConfig.cache.decryptEnabled ? codec : undefined,
        onLog: (entry) => this.appendLogEntry(entry),
        onLoginValuesChanged: (values) => this.onLoginValuesChanged?.(values),
      });
      created.push(async () => { await this.http?.stop(); this.http = undefined; });
      this.address = await this.startHttpWithRecovery(this.http, startingConfig.server.port);
      this.state = "running";
      // 只有完整启动成功后才更新“实际运行配置”，失败回滚始终以此前快照为准。
      this.lastRunningConfig = cloneConfig(startingConfig);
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

  /**
   * 启动 HTTP 监听器，并在可自动恢复的 808x 端口被占用时执行一次恢复。
   *
   * @param http 本次启动创建的主代理运行时。
   * @param port 本次启动使用的端口；只有 808x 自动恢复端口段会触发终止占用进程。
   * @returns 实际监听地址。
   */
  private async startHttpWithRecovery(http: HttpRuntime, port: number): Promise<HttpProxyAddress> {
    try {
      return await http.start();
    } catch (error) {
      // 非端口占用或非 808x 端口直接交给启动失败流程，避免误终止其他服务。
      if (!isAddressInUse(error) || !isAutoRecoverablePort(port)) throw error;
      await this.recoverOccupiedPort(port);
      return http.start();
    }
  }

  public async stop(): Promise<RuntimeStatus> {
    // 用户主动停止时取消尚未执行的自动重启，避免停止后又被定时器重新拉起。
    this.cancelConfigRestart();
    return this.enqueueLifecycle(() => this.stopInternal());
  }

  private async stopInternal(): Promise<RuntimeStatus> {
    if (this.state === "stopped") return this.status();
    // 无论由用户停止还是自动重启触发，都先取消尚未执行的定时器，防止停服后又被旧任务拉起。
    this.cancelConfigRestart();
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
    this.lastRunningConfig = undefined;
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

  /**
   * 保存代理配置，并在运行配置真实变化时安排一次合并重启。
   *
   * 多次输入框失焦产生的保存会串行落盘；重启定时器使用最新配置，只在最后一次变化后执行。
   *
   * @param config 渲染进程提交的完整代理配置。
   * @returns 配置完成持久化后即返回；运行中的监听器重启由内部定时器继续执行。
   * @throws 配置无效、持久化失败或本地服务配置应用失败时抛出错误，并回滚到旧配置。
   */
  public async saveConfig(config: AppConfig): Promise<void> {
    const queued = this.configMutationQueue.then(
      () => this.saveConfigInternal(config),
      () => this.saveConfigInternal(config),
    );
    // 队列自身吞掉失败，保证后续保存仍能继续；原调用方仍收到本次保存的真实错误。
    this.configMutationQueue = queued.catch(() => undefined);
    return queued;
  }

  /**
   * 执行单次配置持久化和热更新，并登记是否需要自动重启。
   *
   * @param config 本次保存的完整配置。
   * @throws 持久化或本地服务热应用失败时抛出错误，运行配置回滚到保存前快照。
   */
  private async saveConfigInternal(config: AppConfig): Promise<void> {
    // 等待正在进行的启停结束，避免自动重启读取配置时与手动启停互相覆盖。
    await this.lifecycleQueue.catch(() => undefined);
    if (!isValidAppConfig(config)) throw new Error(`Invalid configuration: ${getAppConfigValidationError(config) ?? "unknown field"}`);
    const previous = cloneConfig(this.config);
    const previousRuntime = runtimeConfigForRestart(this.lastRunningConfig ?? previous);
    const nextRuntime = runtimeConfigForRestart(config);
    const runtimeChanged = !isDeepStrictEqual(previousRuntime, nextRuntime);
    const localServerWasRunning = this.localServer.status().state === "running";
    const localServiceChanged = !isDeepStrictEqual(previous.localService, config.localService);
    // 本地服务器配置只在它实际运行时短暂停止；主代理的自动重启不会影响 7778 端口。
    if (localServerWasRunning && localServiceChanged) await this.localServer.stop();
    this.config = cloneConfig(config);
    // Mock 规则属于热配置：同时更新主代理与本地服务器，避免 7778 端口继续使用旧规则。
    this.http?.setMockRules?.(this.config.mockRules ?? []);
    this.localServer.setMockRules?.(this.config.mockRules ?? []);
    try {
      await this.configStore?.save(this.config);
      await this.localService.configure(this.config.localService);
    } catch (error) {
      this.config = previous;
      // 持久化失败时两处运行时配置一起回滚，保证页面展示与实际行为一致。
      this.http?.setMockRules?.(previous.mockRules ?? []);
      this.localServer.setMockRules?.(previous.mockRules ?? []);
      await this.localService.configure(previous.localService).catch(() => undefined);
      if (localServerWasRunning && localServiceChanged && previous.localService?.enabled === true) await this.localServer.start();
      throw error;
    }
    if (localServerWasRunning && localServiceChanged && this.config.localService?.enabled === true) await this.localServer.start();

    // 用“当前实际运行配置”与最新保存配置比较；如果改完又改回原值，则取消尚未执行的重启。
    const needsRestart = this.state === "running"
      && !isDeepStrictEqual(runtimeConfigForRestart(this.lastRunningConfig ?? this.config), runtimeConfigForRestart(this.config));
    if (!needsRestart) {
      this.cancelConfigRestart();
      return;
    }
    // 已存在待执行重启时，只有新的运行配置变化才重置合并窗口；纯热配置保存不延长等待。
    if (runtimeChanged || this.configRestartTimer === undefined) this.scheduleConfigRestart();
  }

  /** 取消尚未执行的运行配置重启，并推进版本使已排队的回调失效。 */
  private cancelConfigRestart(): void {
    this.configRestartRevision += 1;
    if (this.configRestartTimer === undefined) return;
    clearTimeout(this.configRestartTimer);
    this.configRestartTimer = undefined;
  }

  /** 在静默窗口结束后登记一次生命周期重启；多次连续保存共享最后一次配置。 */
  private scheduleConfigRestart(): void {
    this.configRestartRevision += 1;
    const revision = this.configRestartRevision;
    if (this.configRestartTimer !== undefined) clearTimeout(this.configRestartTimer);
    this.configRestartTimer = setTimeout(() => {
      this.configRestartTimer = undefined;
      void this.enqueueLifecycle(() => this.restartForConfigChange(revision)).catch((error) => {
        // 后台定时任务没有 IPC 调用方，通过运行状态错误让界面轮询后显示失败原因。
        this.error = error instanceof Error ? error.message : "代理自动重启失败";
      });
    }, this.configRestartDelayMs);
    // 定时器不应阻止应用退出；关闭流程会通过 stop 主动取消待执行任务。
    this.configRestartTimer.unref?.();
  }

  /**
   * 停止旧监听器并启动最新配置；新配置启动失败时恢复上一次成功运行的启动字段。
   *
   * @param revision 定时器登记时的版本；版本已过期说明期间发生了新的保存或主动停止。
   */
  private async restartForConfigChange(revision: number): Promise<void> {
    // 新保存重置了定时器或用户已经停止服务时，当前回调不再产生任何副作用。
    if (revision !== this.configRestartRevision || this.state !== "running") return;
    const targetConfig = cloneConfig(this.config);
    const previousConfig = cloneConfig(this.lastRunningConfig ?? targetConfig);
    if (isDeepStrictEqual(runtimeConfigForRestart(previousConfig), runtimeConfigForRestart(targetConfig))) return;

    await this.stopInternal();
    try {
      await this.startInternal(targetConfig);
      return;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "新配置启动失败";
      // 保留最新请求模板、Mock 和本地服务热配置，只恢复旧监听器真正依赖的字段。
      this.config = restoreRuntimeConfig(this.config, previousConfig);
      this.localServer.setMockRules?.(this.config.mockRules ?? []);
      await this.localService.configure(this.config.localService).catch(() => undefined);
      let persistenceError = "";
      try {
        await this.configStore?.save(this.config);
      } catch (rollbackSaveError) {
        persistenceError = rollbackSaveError instanceof Error ? `；回滚配置保存失败：${rollbackSaveError.message}` : "；回滚配置保存失败";
      }
      try {
        await this.startInternal(this.config);
        // 启动旧配置成功后将回滚原因写入运行状态，界面会提示用户本次修改未生效。
        this.error = `配置变更未生效，已恢复原配置：${reason}${persistenceError}`;
      } catch (rollbackError) {
        const rollbackReason = rollbackError instanceof Error ? rollbackError.message : "旧配置启动失败";
        this.error = `配置变更失败且旧配置恢复失败：${reason}；${rollbackReason}${persistenceError}`;
      }
    }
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
