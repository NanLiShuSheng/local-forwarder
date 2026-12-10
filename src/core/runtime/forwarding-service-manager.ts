import crypto from "node:crypto";
import path from "node:path";
import type { AppConfig, CopyMockRulesResult, LocalServiceStatus, LocalServiceTestRequest, LocalServiceTestResponse, LogEntry, LogUpdate, ProxyInstance, ProxyInstanceSummary, ProxyWorkspace, RuntimeStatus } from "../../shared/contracts";
import { createDefaultConfig } from "../config/model";
import { mergeMockRulesForEnvironment } from "../../shared/mock-rules";
import { ForwardingService, type ForwardingServiceOptions } from "./forwarding-service";
import { createTztCodecPool, type TztCodec } from "../tcp/tzt-codec";

/** 管理器操作的代理服务抽象，用于隔离真实运行时与测试替身。 */
export interface ManagedForwardingService {
  start(): Promise<RuntimeStatus>;
  stop(): Promise<RuntimeStatus>;
  status(): RuntimeStatus;
  getConfig(): AppConfig;
  saveConfig(config: AppConfig): Promise<void>;
  getLogs(): LogEntry[];
  /** 新实现提供的日志增量读取；旧实现缺失时由管理器回退到全量读取。 */
  getLogsAfter?(revision: number): LogUpdate;
  clearLogs(): void;
  recordLog(entry: LogEntry): void;
  mergeLocalValues(values: Record<string, string>): void;
  getMapValues(): Record<string, string>;
  setMapValues(values: Record<string, string>): void;
  getFileValues(): Record<string, string>;
  setFileValue(filename: string, value: string): void;
  deleteFileValue(filename: string): void;
  clearFileValues(): void;
  setRuntimeValues?(values: Record<string, string>): void;
  getLocalServiceStatus?(): LocalServiceStatus;
  reloadLocalService?(): Promise<LocalServiceStatus>;
  startLocalService?(): Promise<LocalServiceStatus>;
  stopLocalService?(): Promise<LocalServiceStatus>;
  testLocalService?(request: LocalServiceTestRequest): Promise<LocalServiceTestResponse>;
  clearLocalServiceLogs?(): LocalServiceStatus;
  disconnectLocalServiceConnection?(id: string): LocalServiceStatus;
}

interface WorkspacePersistence {
  save(workspace: ProxyWorkspace): Promise<void>;
}

/** 转发服务管理器构造参数。 */
export interface ForwardingServiceManagerOptions {
  workspace: ProxyWorkspace;
  workspaceStore: WorkspacePersistence;
  serviceFactory?: (config: AppConfig, configStore: ForwardingServiceOptions["configStore"], options?: Pick<ForwardingServiceOptions, "onLoginValuesChanged">) => ManagedForwardingService;
  defaultCacheRoot?: string;
  /** 内置 H5JY.ini / PSWCode.ini 所在目录。 */
  localServiceConfigDirectory?: string;
  /** 登录缓存落盘防抖时间，单位为毫秒；测试可缩短，生产默认 250 ms。 */
  loginPersistDelayMs?: number;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isWildcardHost(host: string): boolean {
  return host === "0.0.0.0" || host === "::" || host === "[::]";
}

function hostsConflict(left: string, right: string): boolean {
  return left === right || isWildcardHost(left) || isWildcardHost(right);
}

function targetForConfig(config: AppConfig): string {
  const jyTarget = config.tcpTargets.find((target) => target.id.toLowerCase() === "jy" || target.name.toLowerCase() === "jy");
  const tcpTarget = jyTarget ?? config.tcpTargets[1] ?? config.tcpTargets.find((target) => target.enabled) ?? config.tcpTargets[0];
  if (tcpTarget !== undefined) return `${tcpTarget.host}:${tcpTarget.port}`;
  const httpTarget = config.httpRules.find((rule) => rule.enabled)?.target ?? config.httpRules[0]?.target;
  return httpTarget ?? "未配置";
}

export class ForwardingServiceManager {
  private workspace: ProxyWorkspace;
  private readonly workspaceStore: WorkspacePersistence;
  private readonly defaultCacheRoot: string | undefined;
  private readonly localServiceConfigDirectory: string | undefined;
  /** 合并短时间内的自动登录捕获，避免每个字段触发一次工作区写入。 */
  private readonly loginPersistDelayMs: number;
  private readonly serviceFactory: NonNullable<ForwardingServiceManagerOptions["serviceFactory"]>;
  private readonly codec: TztCodec;
  private readonly services = new Map<string, ManagedForwardingService>();
  private saveQueue: Promise<void> = Promise.resolve();
  /** 等待中的登录缓存防抖定时器；关闭时必须显式 flush。 */
  private deferredPersistTimer: ReturnType<typeof setTimeout> | undefined;

  /** 创建工作区服务，并把登录缓存写入延迟限制为至少 1 ms。 */
  public constructor(options: ForwardingServiceManagerOptions) {
    this.workspace = this.normalizeWorkspace(options.workspace);
    this.workspaceStore = options.workspaceStore;
    this.defaultCacheRoot = options.defaultCacheRoot;
    this.localServiceConfigDirectory = options.localServiceConfigDirectory;
    this.loginPersistDelayMs = Math.max(1, options.loginPersistDelayMs ?? 250);
    this.codec = createTztCodecPool();
    this.serviceFactory = options.serviceFactory ?? ((config, configStore) => new ForwardingService({
      config,
      configStore,
      codec: this.codec,
      localServiceConfigDirectory: this.localServiceConfigDirectory,
    }));
    for (const instance of this.workspace.instances) {
      this.createService(instance);
    }
  }

  public getSelectedInstanceId(): string {
    return this.workspace.selectedInstanceId;
  }

  public getTztCodec(): TztCodec {
    return this.codec;
  }

  public async select(id: string): Promise<void> {
    this.requireInstance(id);
    this.workspace.selectedInstanceId = id;
    await this.persist();
  }

  public list(): ProxyInstanceSummary[] {
    return this.workspace.instances.map((instance) => this.summary(instance));
  }

  public async create(): Promise<ProxyInstanceSummary> {
    const id = this.newId();
    const config = createDefaultConfig();
    const selected = this.currentInstance();
    config.server.bindHost = selected.config.server.bindHost;
    config.server.port = this.nextPort();
    this.assignCacheRoot(config, id);
    const instance: ProxyInstance = { id, name: `代理实例 ${this.workspace.instances.length + 1}`, config, loginCache: {} };
    this.workspace.instances.push(instance);
    this.workspace.selectedInstanceId = id;
    this.createService(instance);
    await this.persist();
    return this.summary(instance);
  }

  public async duplicate(): Promise<ProxyInstanceSummary> {
    const source = this.currentInstance();
    const id = this.newId();
    const config = clone(source.config);
    config.server.port = this.nextPort();
    this.assignCacheRoot(config, id);
    const instance: ProxyInstance = { id, name: `${source.name} 副本`, config, loginCache: {} };
    this.workspace.instances.push(instance);
    this.workspace.selectedInstanceId = id;
    this.createService(instance);
    await this.persist();
    return this.summary(instance);
  }

  public async rename(id: string, name: string): Promise<void> {
    const normalizedName = name.trim();
    if (normalizedName === "") throw new Error("代理名称不能为空");
    const instance = this.requireInstance(id);
    instance.name = normalizedName;
    await this.persist();
  }

  public async remove(id: string): Promise<void> {
    if (this.workspace.instances.length <= 1) throw new Error("至少保留一个代理实例");
    this.requireInstance(id);
    await this.requireService(id).stop();
    this.services.delete(id);
    this.workspace.instances = this.workspace.instances.filter((candidate) => candidate.id !== id);
    if (this.workspace.selectedInstanceId === id) this.workspace.selectedInstanceId = this.workspace.instances[0]!.id;
    await this.persist();
  }

  public getConfig(id = this.workspace.selectedInstanceId): AppConfig {
    return this.requireService(id).getConfig();
  }

  public async saveConfig(config: AppConfig): Promise<void> {
    const instance = this.currentInstance();
    const service = this.requireService();
    await service.saveConfig({ ...config, localValues: this.runtimeValues(instance), mapValues: service.getMapValues() });
  }

  public async copyMockRules(sourceInstanceId: string, targetInstanceIds: string[]): Promise<CopyMockRulesResult> {
    this.requireInstance(sourceInstanceId);
    if (targetInstanceIds.length === 0) throw new Error("请选择目标环境");
    if (targetInstanceIds.length > this.workspace.instances.length) throw new Error("目标环境数量无效");
    if (new Set(targetInstanceIds).size !== targetInstanceIds.length) throw new Error("目标环境不能重复");
    if (targetInstanceIds.includes(sourceInstanceId)) throw new Error("源环境不能作为目标环境");
    for (const id of targetInstanceIds) this.requireInstance(id);

    const sourceRules = clone(this.requireService(sourceInstanceId).getConfig().mockRules ?? []);
    if (sourceRules.length === 0) throw new Error("当前环境没有可复制的 Mock 规则");

    const copiedInstanceIds: string[] = [];
    const failedInstances: NonNullable<CopyMockRulesResult["failedInstances"]> = [];
    for (const [index, targetId] of targetInstanceIds.entries()) {
      const target = this.requireInstance(targetId);
      if (failedInstances.length > 0) {
        failedInstances.push({ id: targetId, name: target.name, error: "未执行" });
        continue;
      }
      try {
        const service = this.requireService(targetId);
        const targetConfig = service.getConfig();
        const mockRules = mergeMockRulesForEnvironment(sourceRules, targetConfig.mockRules ?? []);
        await service.saveConfig({ ...targetConfig, mockRules });
        copiedInstanceIds.push(targetId);
      } catch (error) {
        failedInstances.push({
          id: targetId,
          name: target.name,
          error: error instanceof Error ? error.message : `第 ${index + 1} 个目标环境保存失败`,
        });
      }
    }

    return {
      ok: failedInstances.length === 0,
      copiedRuleCount: sourceRules.length,
      copiedInstanceIds,
      failedInstances,
    };
  }

  public async start(id = this.workspace.selectedInstanceId): Promise<RuntimeStatus> {
    const instance = this.requireInstance(id);
    this.assertPortAvailable(instance);
    return this.requireService(id).start();
  }

  public async stop(id = this.workspace.selectedInstanceId): Promise<RuntimeStatus> {
    return this.requireService(id).stop();
  }

  public async startAll(): Promise<void> {
    const failures: string[] = [];
    for (const instance of this.workspace.instances) {
      const state = this.requireService(instance.id).status().state;
      if (state === "running" || state === "starting") continue;
      try {
        await this.start(instance.id);
      } catch (error) {
        failures.push(`${instance.name}：${error instanceof Error ? error.message : "启动失败"}`);
      }
    }
    if (failures.length > 0) throw new Error(failures.join("；"));
  }

  public status(id = this.workspace.selectedInstanceId): RuntimeStatus {
    return this.requireService(id).status();
  }

  public getLogs(id = this.workspace.selectedInstanceId): LogEntry[] {
    return this.requireService(id).getLogs();
  }

  /** 读取当前实例的日志增量；为旧服务实现保留一次性全量回退。 */
  public getLogsAfter(revision: number, id = this.workspace.selectedInstanceId): LogUpdate {
    const service = this.requireService(id);
    if (service.getLogsAfter !== undefined) return service.getLogsAfter(revision);
    // 旧实现没有 revision 信息，只能要求渲染端以本次结果整体替换。
    const entries = service.getLogs();
    return { revision: entries.length, entries, reset: true };
  }

  public clearLogs(id = this.workspace.selectedInstanceId): void {
    this.requireService(id).clearLogs();
  }

  public getLocalServiceStatus(id = this.workspace.selectedInstanceId): LocalServiceStatus {
    return this.requireService(id).getLocalServiceStatus?.() ?? {
      enabled: false,
      routeAddress: "",
      h5jy: { configured: false, modulusCount: 0, privateKeyCount: 0, error: "本地服务器不可用" },
      pswCode: { configured: false, error: "本地服务器不可用" },
    };
  }

  public async reloadLocalService(id = this.workspace.selectedInstanceId): Promise<LocalServiceStatus> {
    const service = this.requireService(id);
    if (service.reloadLocalService === undefined) throw new Error("本地服务器不可用");
    return service.reloadLocalService();
  }

  public async startLocalService(id = this.workspace.selectedInstanceId): Promise<LocalServiceStatus> {
    const service = this.requireService(id);
    if (service.startLocalService === undefined) throw new Error("本地服务器不可用");
    return service.startLocalService();
  }

  public async stopLocalService(id = this.workspace.selectedInstanceId): Promise<LocalServiceStatus> {
    const service = this.requireService(id);
    if (service.stopLocalService === undefined) throw new Error("本地服务器不可用");
    return service.stopLocalService();
  }

  public clearLocalServiceLogs(id = this.workspace.selectedInstanceId): LocalServiceStatus {
    const service = this.requireService(id);
    if (service.clearLocalServiceLogs === undefined) throw new Error("本地服务器不可用");
    return service.clearLocalServiceLogs();
  }

  public disconnectLocalServiceConnection(id: string, instanceId = this.workspace.selectedInstanceId): LocalServiceStatus {
    const service = this.requireService(instanceId);
    if (service.disconnectLocalServiceConnection === undefined) throw new Error("本地服务器不可用");
    return service.disconnectLocalServiceConnection(id);
  }

  public async testLocalService(request: LocalServiceTestRequest, id = this.workspace.selectedInstanceId): Promise<LocalServiceTestResponse> {
    const service = this.requireService(id);
    if (service.testLocalService === undefined) return { ok: false, error: "本地服务器不可用" };
    return service.testLocalService(request);
  }

  public recordLog(entry: LogEntry, id = this.workspace.selectedInstanceId): void {
    this.requireService(id).recordLog(entry);
  }

  public mergeLocalValues(values: Record<string, string>): void {
    this.mergeLoginCache(values);
  }

  public getSharedValues(): Record<string, string> {
    return { ...(this.workspace.sharedValues ?? {}) };
  }

  public async saveSharedValues(values: Record<string, string>): Promise<void> {
    this.workspace.sharedValues = { ...values };
    for (const instance of this.workspace.instances) this.applyRuntimeValues(instance);
    await this.persist();
  }

  public getLoginCache(id = this.workspace.selectedInstanceId): Record<string, string> {
    return { ...(this.requireInstance(id).loginCache ?? {}) };
  }

  public getMapValues(id = this.workspace.selectedInstanceId): Record<string, string> {
    return { ...this.requireService(id).getMapValues() };
  }

  public getFileValues(id = this.workspace.selectedInstanceId): Record<string, string> {
    return { ...this.requireService(id).getFileValues() };
  }

  public async saveFileValue(filename: string, value: string, id = this.workspace.selectedInstanceId): Promise<void> {
    if (typeof filename !== "string" || filename.length === 0) throw new Error("文件名不能为空");
    if (filename.includes("/") || filename.includes("\\") || filename === "." || filename === "..") throw new Error("文件名不能包含路径分隔符");
    if (typeof value !== "string") throw new Error("文件缓存内容无效");
    const instance = this.requireInstance(id);
    const service = this.requireService(id);
    service.setFileValue(filename, value);
    await this.persistFileValues(instance, service);
  }

  public async deleteFileValue(filename: string, id = this.workspace.selectedInstanceId): Promise<void> {
    if (typeof filename !== "string" || filename.length === 0) throw new Error("文件名不能为空");
    const instance = this.requireInstance(id);
    const service = this.requireService(id);
    service.deleteFileValue(filename);
    await this.persistFileValues(instance, service);
  }

  public async clearFileValues(id = this.workspace.selectedInstanceId): Promise<void> {
    const instance = this.requireInstance(id);
    const service = this.requireService(id);
    service.clearFileValues();
    await this.persistFileValues(instance, service);
  }

  private async persistFileValues(instance: ProxyInstance, service: ManagedForwardingService): Promise<void> {
    const legacy = instance.config.legacy ?? { files: {}, extra: {} };
    const files = { ...legacy.files };
    for (const key of Object.keys(files)) {
      if (typeof files[key] === "string") delete files[key];
    }
    Object.assign(files, service.getFileValues());
    instance.config = { ...instance.config, legacy: { ...legacy, files } };
    await this.persist();
  }

  public async saveMapValues(values: Record<string, string>, id = this.workspace.selectedInstanceId): Promise<void> {
    const instance = this.requireInstance(id);
    this.requireService(id).setMapValues(values);
    instance.config.mapValues = { ...values };
    await this.persist();
  }

  public async saveLoginCache(values: Record<string, string>, id = this.workspace.selectedInstanceId): Promise<void> {
    const instance = this.requireInstance(id);
    instance.loginCache = { ...values };
    this.applyRuntimeValues(instance);
    await this.persist();
  }

  /**
   * 合并自动捕获的登录值，并合并短时间内的磁盘写入。
   * 运行时值立即更新，持久化延迟到定时器或 close() 时执行。
   */
  public mergeLoginCache(values: Record<string, string>, id = this.workspace.selectedInstanceId): void {
    const instance = this.requireInstance(id);
    instance.loginCache = { ...(instance.loginCache ?? {}), ...values };
    this.applyRuntimeValues(instance);
    this.scheduleLoginPersistence();
  }

  public async stopAll(): Promise<void> {
    for (const service of this.services.values()) {
      if (service.status().state !== "stopped") await service.stop().catch(() => undefined);
      await service.stopLocalService?.().catch(() => undefined);
    }
  }

  /** 关闭前先刷新待写工作区，再停止所有代理并释放共享编解码器。 */
  public async close(): Promise<void> {
    await this.flushDeferredPersistence();
    // 定时器可能已经触发但保存队列仍在执行，必须等待最后一次快照落盘。
    await this.saveQueue.catch(() => undefined);
    await this.stopAll();
    await this.codec.close?.();
  }

  /** 首次捕获时启动防抖窗口；窗口内后续捕获只更新内存快照。 */
  private scheduleLoginPersistence(): void {
    if (this.deferredPersistTimer !== undefined) return;
    this.deferredPersistTimer = setTimeout(() => {
      this.deferredPersistTimer = undefined;
      // 后台保存失败不能产生未处理的 rejection，下一次捕获或关闭仍可重试。
      void this.persist().catch(() => undefined);
    }, this.loginPersistDelayMs);
    this.deferredPersistTimer.unref?.();
  }

  /** 在应用退出前取消待执行定时器并立即保存当前工作区。 */
  private async flushDeferredPersistence(): Promise<void> {
    if (this.deferredPersistTimer === undefined) return;
    clearTimeout(this.deferredPersistTimer);
    this.deferredPersistTimer = undefined;
    await this.persist().catch(() => undefined);
  }

  private currentInstance(): ProxyInstance {
    return this.requireInstance(this.workspace.selectedInstanceId);
  }

  private requireInstance(id: string): ProxyInstance {
    const instance = this.workspace.instances.find((candidate) => candidate.id === id);
    if (instance === undefined) throw new Error("代理实例不存在");
    return instance;
  }

  private requireService(id = this.workspace.selectedInstanceId): ManagedForwardingService {
    this.requireInstance(id);
    const service = this.services.get(id);
    if (service === undefined) throw new Error("代理实例不存在");
    return service;
  }

  private createService(instance: ProxyInstance): void {
    this.services.set(instance.id, this.serviceFactory(this.runtimeConfig(instance), { save: (config) => this.persistConfig(instance.id, config) }, {
      onLoginValuesChanged: (values) => this.mergeLoginCache(values, instance.id),
    }));
  }

  private summary(instance: ProxyInstance): ProxyInstanceSummary {
    const config = instance.config;
    return {
      id: instance.id,
      name: instance.name,
      selected: instance.id === this.workspace.selectedInstanceId,
      bindHost: config.server.bindHost,
      port: config.server.port,
      target: targetForConfig(config),
      requestHost: config.request?.host,
      requestPort: config.request?.port,
      requestTransport: config.request?.transport === "http" ? "http" : config.request === undefined ? undefined : "tzt",
      loginCacheCount: Object.keys(instance.loginCache ?? {}).length,
      status: this.requireService(instance.id).status(),
    };
  }

  private assertPortAvailable(instance: ProxyInstance): void {
    for (const other of this.workspace.instances) {
      if (other.id === instance.id) continue;
      const state = this.requireService(other.id).status().state;
      if ((state === "running" || state === "starting") && other.config.server.port === instance.config.server.port && hostsConflict(other.config.server.bindHost, instance.config.server.bindHost)) {
        throw new Error(`端口 ${instance.config.server.port} 已被${other.name}占用`);
      }
    }
  }

  private nextPort(): number {
    const ports = this.workspace.instances.map((instance) => instance.config.server.port);
    let candidate = ports.length === 0 ? 8080 : Math.max(8080, ...ports) + 1;
    while (ports.includes(candidate)) candidate += 1;
    return candidate;
  }

  private assignCacheRoot(config: AppConfig, id: string): void {
    if (this.defaultCacheRoot !== undefined) {
      config.cache.rootDir = path.join(this.defaultCacheRoot, id);
    } else if (config.cache.rootDir !== "") {
      config.cache.rootDir = `${config.cache.rootDir}-${id}`;
    }
  }

  private newId(): string {
    let id = `proxy-${crypto.randomUUID()}`;
    while (this.workspace.instances.some((instance) => instance.id === id)) id = `proxy-${crypto.randomUUID()}`;
    return id;
  }

  private persistConfig(id: string, config: AppConfig): Promise<void> {
    const instance = this.requireInstance(id);
    instance.config = { ...clone(config), localValues: {} };
    return this.persist();
  }

  private normalizeWorkspace(workspace: ProxyWorkspace): ProxyWorkspace {
    return {
      version: 1,
      selectedInstanceId: workspace.selectedInstanceId,
      sharedValues: { ...(workspace.sharedValues ?? {}) },
      instances: workspace.instances.map((instance) => ({
        ...clone(instance),
        config: { ...clone(instance.config), localValues: {} },
        loginCache: { ...(instance.loginCache ?? instance.config.localValues) },
      })),
    };
  }

  private runtimeValues(instance: ProxyInstance): Record<string, string> {
    return { ...(this.workspace.sharedValues ?? {}), ...(instance.loginCache ?? {}) };
  }

  private runtimeConfig(instance: ProxyInstance): AppConfig {
    return { ...clone(instance.config), localValues: this.runtimeValues(instance) };
  }

  private applyRuntimeValues(instance: ProxyInstance): void {
    this.services.get(instance.id)?.setRuntimeValues?.(this.runtimeValues(instance));
  }

  private persist(): Promise<void> {
    const snapshot = clone(this.workspace);
    const result = this.saveQueue.then(() => this.workspaceStore.save(snapshot), () => this.workspaceStore.save(snapshot));
    this.saveQueue = result.then(() => undefined, () => undefined);
    return result;
  }
}
