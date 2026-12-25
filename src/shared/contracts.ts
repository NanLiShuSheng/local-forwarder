export type RuntimeState = "stopped" | "starting" | "running" | "stopping" | "error";

export interface ForwardRule {
  id: string;
  name: string;
  match: string;
  target: string;
  rewrite?: string;
  enabled: boolean;
}

export type MockRuleMethod = "*" | "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type MockRuleMatchType = "exact" | "prefix";

export interface MockResponseAlternative {
  id: string;
  name: string;
  body: string;
}

export interface MockRule {
  id: string;
  name: string;
  enabled: boolean;
  method: MockRuleMethod;
  match: string;
  matchType?: MockRuleMatchType;
  reqxmlAction?: string;
  reqxmlServiceId?: string;
  requestParams?: string;
  status: number;
  delayMs: number;
  headers: Record<string, string>;
  /** 当前实际返回的应答正文；有备选时与当前备选保持同步。 */
  body: string;
  /** 同一规则下可切换的多套应答正文；旧规则可继续只使用 body。 */
  responseAlternatives?: MockResponseAlternative[];
  activeResponseAlternativeId?: string;
}

export interface MockTestRequest {
  method: Exclude<MockRuleMethod, "*">;
  path: string;
  body?: string;
}

export interface MockTestResponse extends OperationResult {
  statusCode?: number;
  statusMessage?: string;
  headers?: Record<string, string>;
  body?: string;
  durationMs?: number;
  hitMock?: boolean;
}

export interface ManualRequestConfig {
  host: string;
  port: number;
  paramsText: string;
  transport?: "tzt" | "http";
  /** 仅用于本次请求：action=100 登录成功后自动查询客户信息并生成测试证件。 */
  generateTestIdCard?: boolean;
}

export interface ManualRequestResponse extends OperationResult {
  statusCode?: number;
  statusMessage?: string;
  body?: string;
  durationMs?: number;
  loginSuccess?: boolean;
  testIdCard?: TestIdCardResult;
}

/** 测试证件使用的客户信息；字段来自登录后的 cxkhxx 客户信息查询应答。 */
export interface TestIdCardInfo {
  name: string;
  idNumber: string;
  address: string;
  issuingAuthority: string;
  birthDate: string;
  validFrom: string;
  validTo: string;
  sex: "男" | "女" | "";
  ethnicity: string;
  customerNumber: string;
}

export type TestIdCardResult =
  | { ok: true; info: TestIdCardInfo; fundAccount?: string; durationMs?: number }
  | { ok: false; error: string; durationMs?: number };

export interface ResponseCompareRequest {
  aAddress: string;
  bAddress: string;
  paramsText: string;
}

export interface ResponseCompareTarget {
  address: string;
  host: string;
  port: number;
  transport: "tzt" | "http";
}

export interface ResponseCompareSide {
  ok: boolean;
  target: ResponseCompareTarget;
  statusCode?: number;
  statusMessage?: string;
  headers: Record<string, string>;
  body: string;
  bodyBytes: number;
  durationMs?: number;
  error?: string;
}

export interface ResponseCompareResult extends OperationResult {
  request?: {
    method: "POST";
    path: "/reqxml";
    paramsText: string;
  };
  a?: ResponseCompareSide;
  b?: ResponseCompareSide;
  durationMs?: number;
}

export type StringToolOperation = "replace" | "remove" | "uppercase" | "lowercase" | "url-encode" | "url-decode" | "json-format";

export interface StringToolConfig {
  inputText: string;
  outputText: string;
  operation: StringToolOperation;
  findText: string;
  replaceText: string;
}

/** 本地服务配置；H5JY/PSWCode 配置内置，私钥从加密目录读取。 */
export interface LocalServiceConfig {
  enabled: boolean;
  encryptionDirectory: string;
  routeAddress: string;
}

export type LocalServerState = "stopped" | "starting" | "running" | "stopping" | "error";

export type LocalServerConnectionState = "connecting" | "active" | "closed" | "error";

/** 局域网地址来源；WiFi 地址用于手机直连，本地地址用于电脑本机或其他网卡访问。 */
export type LocalServerLanScope = "local" | "wifi";

/** 本地服务器可访问的局域网 IPv4 地址及其网卡信息。 */
export interface LocalServerLanAddress {
  address: string;
  interfaceName: string;
  scope: LocalServerLanScope;
}

/** 当前接入本地服务器的客户端连接；用于页面实时展示在线设备。 */
export interface LocalServerConnection {
  id: string;
  remoteAddress: string;
  remotePort: number;
  protocol: "pending" | "http" | "tcp";
  connectedAt: string;
  durationMs: number;
  bytesIn: number;
  bytesOut: number;
  state: LocalServerConnectionState;
  route?: string;
}

export type LocalServerLogKind = "connection" | "request" | "response" | "system";

/** 本地服务器自己的结构化日志，避免与代理实例日志相互污染。 */
export interface LocalServerLogEntry {
  id: string;
  timestamp: string;
  level: "debug" | "info" | "warn" | "error";
  kind: LocalServerLogKind;
  message: string;
  /** 该请求由 Mock 规则直接应答；用于本地服务器日志区分真实转发。 */
  mock?: boolean;
  /** 命中的 Mock 规则名称；仅在 mock=true 时出现。 */
  mockRuleName?: string;
  /** 命中的 Mock 规则 ID；用于与活动日志共用快速 Mock 与详情能力。 */
  mockRuleId?: string;
  protocol?: "http" | "tcp";
  connectionId?: string;
  remoteAddress?: string;
  route?: string;
  action?: string;
  requestPath?: string;
  /** 原始请求行与请求体，格式与活动日志的 requestParams 一致。 */
  requestParams?: string;
  /** 上游或 Mock 返回的应答正文，格式与活动日志的 responseData 一致。 */
  responseData?: string;
  statusCode?: number;
  durationMs?: number;
  bytesIn?: number;
  bytesOut?: number;
  json?: string;
}

/** 本地 HTTP 服务器的监听状态；与代理实例的 8080 端口相互独立。 */
export interface LocalServerStatus {
  state: LocalServerState;
  bindHost: string;
  port: number;
  projectPath?: string;
  lanAddresses: string[];
  lanInterfaces: LocalServerLanAddress[];
  connections: LocalServerConnection[];
  logs: LocalServerLogEntry[];
  error?: string;
  warning?: string;
}

export interface LocalServiceStatus {
  enabled: boolean;
  routeAddress: string;
  routeError?: string;
  h5jy: {
    configured: boolean;
    modulusCount: number;
    privateKeyCount: number;
    error?: string;
  };
  pswCode: {
    configured: boolean;
    codeType?: number;
    codeLength?: number;
    tokenTimeSeconds?: number;
    debug?: boolean;
    includeBase64Head?: boolean;
    addLine?: number;
    error?: string;
  };
  server?: LocalServerStatus;
}

export interface LocalServiceTestRequest {
  action: string;
  params: Record<string, string>;
}

export interface LocalServiceTestResponse extends OperationResult {
  action?: string;
  modified?: boolean;
  body?: string;
  decryptedFields?: string[];
  durationMs?: number;
}

export interface ForwardingAddressHistory {
  hq: string[];
  jy: string[];
  zx: string[];
}

export interface AppConfig {
  server: {
    bindHost: string;
    port: number;
    timeoutMs: number;
    loggingEnabled: boolean;
  };
  projectPath?: string;
  httpRules: ForwardRule[];
  tcpTargets: Array<{
    id: string;
    name: string;
    host: string;
    port: number;
    protocol?: "http" | "https";
    basePath?: string;
    transport?: "tcp" | "http";
    enabled: boolean;
  }>;
  forwardingAddressHistory?: ForwardingAddressHistory | string[];
  localText?: string;
  localValues: Record<string, string>;
  mapValues: Record<string, string>;
  accounts: Record<string, Record<string, string>>;
  cache: {
    rootDir: string;
    downloadTarget: string;
    decryptEnabled: boolean;
    autoDownload: boolean;
  };
  request?: ManualRequestConfig;
  stringTool?: StringToolConfig;
  localService?: LocalServiceConfig;
  mockRules?: MockRule[];
  legacy?: LegacyData;
}

export interface LegacyData {
  files: Record<string, unknown>;
  extra: Record<string, unknown>;
}

export interface LogEntry {
  timestamp: string;
  level: "debug" | "info" | "warn" | "error";
  message: string;
  direction?: "inbound" | "outbound";
  protocol?: "http" | "https" | "tcp";
  ruleId?: string;
  statusCode?: number;
  durationMs?: number;
  requestType?: "fetch" | "xhr" | "http";
  requestPath?: string;
  requestParams?: string;
  responseData?: string;
  mockRuleId?: string;
  mockRuleName?: string;
}

/**
 * 日志增量响应。
 * `revision` 是服务端当前游标；`reset` 为真时，`entries` 表示完整保留窗口而不是增量。
 */
export interface LogUpdate {
  /** 服务端最近一次分配的安全整数日志版本。 */
  revision: number;
  /** 本次新增日志；在 reset 场景下为当前完整日志窗口。 */
  entries: LogEntry[];
  /** 客户端游标失效、切换实例或清空日志时要求整体替换本地日志。 */
  reset: boolean;
}

export interface RuntimeStatus {
  state: RuntimeState;
  requestCount: number;
  tcpConnections: number;
  error?: string;
}

export interface ProxyInstance {
  id: string;
  name: string;
  config: AppConfig;
  loginCache?: Record<string, string>;
}

export interface ProxyWorkspace {
  version: 1;
  selectedInstanceId: string;
  instances: ProxyInstance[];
  sharedValues?: Record<string, string>;
}

export interface ProxyInstanceSummary {
  id: string;
  name: string;
  selected: boolean;
  bindHost: string;
  port: number;
  target: string;
  requestHost?: string;
  requestPort?: number;
  requestTransport?: "tzt" | "http";
  loginCacheCount: number;
  status: RuntimeStatus;
}

export interface CopyMockRulesFailure {
  id: string;
  name: string;
  error: string;
}

export interface CopyMockRulesResult extends OperationResult {
  copiedRuleCount?: number;
  copiedInstanceIds?: string[];
  failedInstances?: CopyMockRulesFailure[];
}

export interface OperationResult {
  ok: boolean;
  error?: string;
}

export type UpdateStateKind = "idle" | "checking" | "available" | "downloading" | "downloaded" | "not-available" | "error";

export interface UpdateInfoSnapshot {
  version: string;
  releaseDate?: string;
  releaseNotes?: string;
}

export interface UpdateProgressSnapshot {
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
}

export interface UpdateState {
  state: UpdateStateKind;
  currentVersion: string;
  installMode?: "automatic" | "manual";
  installerOpened?: boolean;
  update?: UpdateInfoSnapshot;
  progress?: UpdateProgressSnapshot;
  error?: string;
}

export interface UpdateOperationResult extends OperationResult {
  skipped?: boolean;
}

export type EncryptionMode = "full" | "incremental";

export type EncryptionDirectoryKind = "input" | "output";

export interface EncryptionPreferences {
  inputDir: string;
  outputDir: string;
  inputHistory: string[];
  outputHistory: string[];
  lowercaseOutput: boolean;
}

export type EncryptionPreferencesPatch = Partial<Pick<EncryptionPreferences, "inputDir" | "outputDir" | "lowercaseOutput">>;

export interface EncryptionFileResult {
  relativePath: string;
  outputPath: string;
}

export interface EncryptionResult extends OperationResult {
  mode?: EncryptionMode;
  canceled?: boolean;
  totalFiles?: number;
  processedFiles?: number;
  skippedFiles?: number;
  missingOutputFiles?: number;
  removedFiles?: number;
  files?: EncryptionFileResult[];
  logs?: string[];
}

export type EncryptionProgressPhase = "scanning" | "processing" | "completed";
export type EncryptionProgressStatus = "encrypting" | "skipping" | "removing" | "completed";

export interface EncryptionProgress {
  mode: EncryptionMode;
  phase: EncryptionProgressPhase;
  status?: EncryptionProgressStatus;
  current: number;
  total: number;
  processedFiles: number;
  skippedFiles: number;
  removedFiles: number;
  relativePath?: string;
}

export type DecryptionDirectoryKind = "input" | "output";

export interface DecryptionPreferences {
  inputDir: string;
  outputDir: string;
  inputHistory: string[];
  outputHistory: string[];
}

export type DecryptionPreferencesPatch = Partial<Pick<DecryptionPreferences, "inputDir" | "outputDir">>;

export interface DecryptionFileResult {
  relativePath: string;
  outputPath: string;
  hashVerified: boolean;
}

export interface DecryptionFailure {
  relativePath: string;
  error: string;
}

export interface DecryptionResult extends OperationResult {
  totalFiles?: number;
  processedFiles?: number;
  failedFiles?: number;
  skippedFiles?: number;
  hashVerifiedFiles?: number;
  files?: DecryptionFileResult[];
  failures?: DecryptionFailure[];
  logs?: string[];
}

export type DecryptionProgressPhase = "scanning" | "processing" | "completed";
export type DecryptionProgressStatus = "decrypting" | "completed" | "failed";

export interface DecryptionProgress {
  phase: DecryptionProgressPhase;
  status?: DecryptionProgressStatus;
  current: number;
  total: number;
  processedFiles: number;
  failedFiles: number;
  relativePath?: string;
}

/** preload 暴露给渲染进程的受控代理 API。 */
export interface ForwarderApi {
  getConfig(): Promise<AppConfig>;
  getAppVersion(): Promise<string>;
  openOfficialWebsite(): Promise<void>;
  getUpdateState(): Promise<UpdateState>;
  checkForUpdates(): Promise<UpdateOperationResult>;
  downloadUpdate(): Promise<UpdateOperationResult>;
  cancelUpdate(): Promise<UpdateOperationResult>;
  installUpdate(): Promise<UpdateOperationResult>;
  onUpdateState(listener: (state: UpdateState) => void): () => void;
  saveConfig(config: AppConfig): Promise<OperationResult>;
  getSharedValues(): Promise<Record<string, string>>;
  saveSharedValues(values: Record<string, string>): Promise<OperationResult>;
  getLoginCache(): Promise<Record<string, string>>;
  saveLoginCache(values: Record<string, string>): Promise<OperationResult>;
  getMapValues(id?: string): Promise<Record<string, string>>;
  saveMapValues(values: Record<string, string>, id?: string): Promise<OperationResult>;
  getFileValues(id?: string): Promise<Record<string, string>>;
  saveFileValue(filename: string, value: string, id?: string): Promise<OperationResult>;
  deleteFileValue(filename: string, id?: string): Promise<OperationResult>;
  clearFileValues(id?: string): Promise<OperationResult>;
  listProxyInstances(): Promise<ProxyInstanceSummary[]>;
  selectProxyInstance(id: string): Promise<OperationResult & { instanceId?: string }>;
  createProxyInstance(): Promise<OperationResult & { instance?: ProxyInstanceSummary }>;
  duplicateProxyInstance(): Promise<OperationResult & { instance?: ProxyInstanceSummary }>;
  renameProxyInstance(id: string, name: string): Promise<OperationResult>;
  deleteProxyInstance(id: string): Promise<OperationResult>;
  selectProjectDirectory(): Promise<OperationResult & { path?: string; canceled?: boolean }>;
  selectEncryptionDirectory(kind: EncryptionDirectoryKind): Promise<OperationResult & { path?: string; canceled?: boolean; preferences?: EncryptionPreferences }>;
  getEncryptionPreferences(): Promise<EncryptionPreferences>;
  saveEncryptionPreferences(patch: EncryptionPreferencesPatch): Promise<OperationResult & { preferences?: EncryptionPreferences }>;
  encryptDirectory(inputDir: string, outputDir: string, mode: EncryptionMode, lowercaseOutput: boolean): Promise<EncryptionResult>;
  cancelEncryption(): Promise<OperationResult>;
  onEncryptionProgress(listener: (progress: EncryptionProgress) => void): () => void;
  selectDecryptionDirectory(kind: DecryptionDirectoryKind): Promise<OperationResult & { path?: string; canceled?: boolean; preferences?: DecryptionPreferences }>;
  getDecryptionPreferences(): Promise<DecryptionPreferences>;
  saveDecryptionPreferences(patch: DecryptionPreferencesPatch): Promise<OperationResult & { preferences?: DecryptionPreferences }>;
  decryptDirectory(inputDir: string, outputDir: string): Promise<DecryptionResult>;
  onDecryptionProgress(listener: (progress: DecryptionProgress) => void): () => void;
  sendRequest(request: ManualRequestConfig): Promise<ManualRequestResponse>;
  compareRequests(request: ResponseCompareRequest): Promise<ResponseCompareResult>;
  testMock(request: MockTestRequest): Promise<MockTestResponse>;
  getLocalServiceStatus(): Promise<LocalServiceStatus>;
  reloadLocalService(): Promise<LocalServiceStatus>;
  startLocalService(): Promise<LocalServiceStatus>;
  stopLocalService(): Promise<LocalServiceStatus>;
  testLocalService(request: LocalServiceTestRequest): Promise<LocalServiceTestResponse>;
  selectLocalServiceDirectory(): Promise<OperationResult & { path?: string; canceled?: boolean }>;
  disconnectLocalServiceConnection(id: string): Promise<LocalServiceStatus>;
  clearLocalServiceLogs(): Promise<LocalServiceStatus>;
  copyMockRules(sourceInstanceId: string, targetInstanceIds: string[]): Promise<CopyMockRulesResult>;
  start(id?: string): Promise<RuntimeStatus>;
  stop(id?: string): Promise<RuntimeStatus>;
  startAll(): Promise<OperationResult>;
  stopAll(): Promise<OperationResult>;
  status(): Promise<RuntimeStatus>;
  logs(): Promise<LogEntry[]>;
  /** 从指定日志版本拉取增量，避免轮询时重复传输完整日志数组。 */
  logUpdates(revision: number): Promise<LogUpdate>;
  clearLogs(): Promise<OperationResult>;
  trackUsageEvent(event: import("./usage-events").UsageFeatureEvent): Promise<boolean>;
}

export const IPC_CHANNELS = {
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
  // 日志轮询使用独立增量通道，保留旧的 logs 通道用于兼容和显式全量读取。
  logUpdates: "runtime:logs:updates",
  clearLogs: "runtime:logs:clear",
  trackUsageEvent: "analytics:event",
} as const;

declare global {
  interface Window {
    forwarder: ForwarderApi;
  }
}
