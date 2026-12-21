import { open, readFile, readdir, realpath, stat } from "node:fs/promises";
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import path from "node:path";
import { inflateSync, gunzipSync } from "node:zlib";
import type { AppConfig, ForwardRule, LogEntry, MockRule } from "../../shared/contracts";
import { hasSuccessfulLoginErrorNo } from "../../shared/local-cache";
import { isReqxmlMockPath } from "../../shared/mock-rules";
import { decodeCachedResource, rewriteLegacyNavigationScript, type CacheResult } from "../cache/file-cache";
import { matchMockRule, writeMockResponse } from "../mock/mock-rule";
import type { LocalService } from "../local-service/local-service";
import type { TztCodec } from "../tcp/tzt-codec";
import { matchRule, parseTarget, substituteVariables } from "../routing/rule-matcher";

/** 单次请求体上限（16 MiB）；超出时直接返回 413，避免占用主进程内存。 */
const MAX_BODY_SIZE = 16 * 1024 * 1024;
/** 单条日志最多保留的请求或响应明细（128 KiB）；超出部分只记录总字节数。 */
const MAX_LOG_DETAIL_SIZE = 128 * 1024;
/** 上游文本响应默认先缓冲到 2 MiB，超过后切换为流式透传。 */
const DEFAULT_RESPONSE_BUFFER_THRESHOLD_BYTES = 2 * 1024 * 1024;
/** 静态资源进程内缓存总上限（64 MiB），按 LRU 淘汰控制长期内存占用。 */
const STATIC_ASSET_CACHE_BYTES = 64 * 1024 * 1024;

export interface TcpBridgeLike {
  request(target: { host: string; port: number }, query: Record<string, string>): Promise<Record<string, unknown>>;
  requestStream?(target: { host: string; port: number }, query: Record<string, string>, onFrame: (frame: Record<string, unknown>) => boolean): TcpBridgeStream | Promise<TcpBridgeStream>;
}

export interface TcpBridgeStream {
  done: Promise<void>;
  cancel: () => void;
}

/** HTTP 代理的监听、路由、缓存与日志配置。 */
export interface HttpProxyOptions {
  bindHost: string;
  port: number;
  timeoutMs: number;
  projectPath?: string;
  defaultDocument?: string;
  httpDirectories?: string[];
  directoryListing?: boolean;
  allowAnyClient?: boolean;
  allowedClientIps?: string[];
  allowStaticCacheFallback?: boolean;
  restrictProjectPaths?: boolean;
  decodeStaticDResources?: boolean;
  headStaticResponses?: boolean;
  logAllRequests?: boolean;
  /** 上游响应缓冲阈值（字节）；非负有限值生效，否则使用默认值。 */
  responseBufferThresholdBytes?: number;
  rules: ForwardRule[];
  mockRules?: MockRule[];
  localValues?: Record<string, string>;
  mapValues?: Record<string, string>;
  fileValues?: Record<string, string>;
  accounts?: Record<string, Record<string, string>>;
  tcpTargets?: AppConfig["tcpTargets"];
  tcpBridge?: TcpBridgeLike;
  localService?: Pick<LocalService, "intercept">;
  cache?: ResourceCacheLike;
  cacheConfig?: Pick<AppConfig["cache"], "downloadTarget" | "autoDownload" | "decryptEnabled">;
  cacheCodec?: Pick<TztCodec, "rc4">;
  onLog?: (entry: LogEntry) => void;
  onLocalValuesChanged?: (values: Record<string, string>) => void;
  onLoginValuesChanged?: (values: Record<string, string>) => void;
  onMapValuesChanged?: (values: Record<string, string>) => void;
  onFileValuesChanged?: (values: Record<string, string>) => void;
}

export interface ResourceCacheLike {
  getOrDownload(relativePath: string, downloader: () => Promise<Uint8Array | Buffer>): Promise<CacheResult>;
  remove(relativePath: string): Promise<void>;
}

export interface HttpProxyAddress {
  host: string;
  port: number;
}

export interface HttpProxyStats {
  requestCount: number;
  successCount: number;
  totalDurationMs: number;
  tcpConnections: number;
}

class RequestTooLargeError extends Error {}

interface ResponseCapture {
  chunks: Buffer[];
  totalBytes: number;
}

/** 上游中继的可预期失败；携带返回给客户端的 HTTP 状态码，默认 502。 */
class UpstreamRelayError extends Error {
  public constructor(message: string, public readonly statusCode = 502) {
    super(message);
  }
}

/**
 * 以总字节数为上限的 LRU Buffer 缓存。
 * Map 的插入顺序表示最近使用顺序，单值超过总上限时不会写入，避免一次大文件淘汰全部热点资源。
 */
class LruBufferCache {
  /** 缓存项按最近使用顺序保存在 Map 中。 */
  private readonly entries = new Map<string, Buffer>();
  /** 当前所有缓存项的字节总数。 */
  private totalBytes = 0;

  /** @param maxBytes 缓存总字节上限；超过上限的单值不会写入。 */
  public constructor(private readonly maxBytes: number) {}

  /** 读取缓存；命中后移到 Map 尾部，未命中返回 undefined。 */
  public get(key: string): Buffer | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  /** 写入或刷新缓存，并在超出总字节上限时淘汰最旧项。 */
  public set(key: string, value: Buffer): void {
    this.delete(key);
    if (value.length > this.maxBytes) return;
    while (this.totalBytes + value.length > this.maxBytes) {
      const oldest = this.entries.entries().next().value as [string, Buffer] | undefined;
      if (oldest === undefined) break;
      this.delete(oldest[0]);
    }
    this.entries.set(key, value);
    this.totalBytes += value.length;
  }

  /** 删除指定缓存项，并同步扣减已占用字节数。 */
  public delete(key: string): void {
    const existing = this.entries.get(key);
    if (existing === undefined) return;
    this.totalBytes -= existing.length;
    this.entries.delete(key);
  }
}

function requestTypeFor(request: IncomingMessage): LogEntry["requestType"] {
  const fetchDestination = typeof request.headers["sec-fetch-dest"] === "string" ? request.headers["sec-fetch-dest"].toLowerCase() : "";
  const requestedWith = typeof request.headers["x-requested-with"] === "string" ? request.headers["x-requested-with"].toLowerCase() : "";
  if (requestedWith === "xmlhttprequest") return "xhr";
  if (fetchDestination === "empty") return "fetch";
  return undefined;
}

function requestPathFor(requestUrl: string | undefined): string | undefined {
  try {
    return new URL(requestUrl ?? "/", "http://local-forwarder.invalid").pathname || "/";
  } catch {
    return undefined;
  }
}

function shouldRecordRequest(requestType: LogEntry["requestType"], requestPath: string | undefined, logAllRequests: boolean | undefined): boolean {
  if (logAllRequests === true || requestType !== undefined) return true;
  return requestPath !== undefined && /^\/req/i.test(requestPath);
}

function isLongLivedRequest(request: IncomingMessage, requestPath: string | undefined): boolean {
  return request.headers["tztforward"] === "forward" || requestPath === "/reqsse";
}

function captureResponse(response: ServerResponse): ResponseCapture {
  const capture: ResponseCapture = { chunks: [], totalBytes: 0 };
  const responseWithOverrides = response as any;
  const originalWrite = responseWithOverrides.write.bind(response);
  const originalEnd = responseWithOverrides.end.bind(response);
  const remember = (chunk: unknown, encoding?: unknown) => {
    if (chunk === undefined || typeof chunk === "function") return;
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : chunk instanceof Uint8Array
        ? Buffer.from(chunk)
        : Buffer.from(String(chunk), typeof encoding === "string" ? encoding as BufferEncoding : "utf8");
    capture.totalBytes += buffer.length;
    if (capture.totalBytes <= MAX_LOG_DETAIL_SIZE) capture.chunks.push(buffer);
    else if (capture.totalBytes - buffer.length < MAX_LOG_DETAIL_SIZE) capture.chunks.push(buffer.subarray(0, MAX_LOG_DETAIL_SIZE - (capture.totalBytes - buffer.length)));
  };
  responseWithOverrides.write = (...args: any[]) => { remember(args[0], args[1]); return originalWrite(...args); };
  responseWithOverrides.end = (...args: any[]) => { remember(args[0], args[1]); return originalEnd(...args); };
  return capture;
}

function cloneMockRules(rules: readonly MockRule[]): MockRule[] {
  return rules.map((rule) => ({
    ...rule,
    headers: { ...rule.headers },
    ...(rule.responseAlternatives === undefined ? {} : { responseAlternatives: rule.responseAlternatives.map((alternative) => ({ ...alternative })) }),
  }));
}

function truncateLogDetail(value: string, totalBytes = Buffer.byteLength(value, "utf8")): string {
  if (totalBytes <= MAX_LOG_DETAIL_SIZE) return value;
  return `${value}\n…（内容过长，已截取前 ${MAX_LOG_DETAIL_SIZE} 字节）`;
}

function requestParamsFor(request: IncomingMessage, body: Buffer): string {
  const requestLine = `${request.method ?? "GET"} ${request.url ?? "/"}`;
  if (body.length === 0) return requestLine;
  return truncateLogDetail(`${requestLine}\n\n${body.toString("utf8")}`);
}

/** 将拦截到的响应转换为日志文本；压缩和二进制响应只记录字节数，避免错误解码与日志膨胀。 */
function responseDataFor(response: ServerResponse, capture: ResponseCapture): string {
  if (capture.totalBytes === 0) return "";
  const contentType = String(response.getHeader("content-type") ?? "").toLowerCase();
  // 日志捕获的是原始网络字节，不能把压缩内容直接按 UTF-8 展示。
  if (String(response.getHeader("content-encoding") ?? "").length > 0) return `[压缩响应，共 ${capture.totalBytes} 字节]`;
  if (contentType.length > 0 && !/(text|json|javascript|xml|x-www-form-urlencoded)/i.test(contentType)) return `[二进制响应，共 ${capture.totalBytes} 字节]`;
  return truncateLogDetail(Buffer.concat(capture.chunks).toString("utf8"), capture.totalBytes);
}

/**
 * 复制可安全透传的上游响应头。
 * 连接级头由当前 ServerResponse 重新协商；content-encoding 和 content-length 保留，确保客户端按原始字节解码。
 */
function passThroughResponseHeaders(headers: IncomingHttpHeaders): Record<string, string | string[]> {
  const output: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || ["connection", "keep-alive", "transfer-encoding"].includes(key.toLowerCase())) continue;
    output[key] = value;
  }
  return output;
}

/** 判断 Content-Type 是否应按二进制立即透传；缺失类型时返回 false，以保留小文本响应处理能力。 */
function isBinaryContentType(contentType: string | string[] | undefined): boolean {
  const header = Array.isArray(contentType) ? contentType.join(",") : contentType ?? "";
  return header.length > 0 && !/(text|json|javascript|xml|x-www-form-urlencoded|event-stream)/i.test(header);
}

/** 仅把合法的非负安全整数 Content-Length 转为 number；缺失、多值取首项，非法值返回 undefined。 */
function numericContentLength(headers: IncomingHttpHeaders): number | undefined {
  const raw = headers["content-length"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function asMutable(values: Record<string, string> | undefined): Record<string, string> {
  return values ?? Object.create(null) as Record<string, string>;
}

function parseParams(requestUrl: string, body: Buffer): Record<string, string> {
  const url = new URL(requestUrl, "http://local-forwarder.invalid");
  const params = new URLSearchParams(url.search);
  if (body.length > 0) {
    const text = body.toString("utf8");
    for (const [key, value] of new URLSearchParams(text)) params.set(key, value);
  }
  return Object.fromEntries(params.entries());
}

interface LegacyActionResponse {
  statusCode: 200 | 204 | 301 | 307;
  location?: string;
  body?: string;
}

const actionTokenPattern = /(?:^|\/)action:(\d+)(?:[/?#]|$)/i;
const actionHostPattern = /^action:(\d+)$/i;

function actionCodeFor(requestUrl: string, hostHeader?: string | string[]): string | undefined {
  const urlMatch = actionTokenPattern.exec(requestUrl);
  if (urlMatch?.[1] !== undefined) return urlMatch[1];
  const host = Array.isArray(hostHeader) ? hostHeader[0] ?? "" : hostHeader ?? "";
  return actionHostPattern.exec(host.trim())?.[1];
}

function isActionInvocationPath(requestUrl: string): boolean {
  const pathname = new URL(requestUrl, "http://local-forwarder.invalid").pathname;
  return pathname === "/" || /^\/action:\d+(?:\/|$)/i.test(pathname);
}

function resolveActionTarget(requestUrl: string, hostHeader?: string | string[]): string | undefined {
  let currentUrl = requestUrl;
  let currentHost = hostHeader;
  for (let depth = 0; depth < 8; depth += 1) {
    if (actionCodeFor(currentUrl, currentHost) === undefined) return undefined;
    const target = new URL(currentUrl, "http://local-forwarder.invalid").searchParams.get("url");
    if (target === null) return undefined;
    const cleanedTarget = target.replace(/[\u4e00-\u9fa5]/g, "");
    if (actionCodeFor(cleanedTarget) === undefined) return cleanedTarget;
    currentUrl = cleanedTarget;
    currentHost = undefined;
  }
  return undefined;
}

function legacyActionResponse(requestUrl: string, hostHeader?: string | string[]): LegacyActionResponse | undefined {
  const actionCode = actionCodeFor(requestUrl, hostHeader);
  if (actionCode === undefined) return undefined;

  if (actionCode === "10002" && isActionInvocationPath(requestUrl)) {
    return {
      statusCode: 200,
      body: "<html><head><meta http-equiv=Content-Type><script type=text/javascript>window.history.go(-2);</script><body><html>",
    };
  }

  const target = resolveActionTarget(requestUrl, hostHeader);
  if (target !== undefined) return { statusCode: actionCode === "1964" ? 301 : 307, location: target };
  if (isActionInvocationPath(requestUrl)) return { statusCode: 204 };
  return undefined;
}

function uppercaseParams(params: Record<string, string>): Record<string, string> {
  const output: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(params)) output[key.toUpperCase()] = value;
  return output;
}

function uppercaseRecordKeys(record: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(record)) output[key.toUpperCase()] = value;
  return output;
}

function sseFramePayload(frame: Record<string, unknown>, binary: boolean): { payload: string; terminal: boolean } {
  const grid: unknown = frame.GRID0 || frame.Grid0;
  const terminal = typeof grid === "string" && grid !== "" && Number(grid) === 0;
  if (binary) {
    const zzkeyByte = frame.zzkeyByte as Record<string, unknown> | undefined;
    const raw = zzkeyByte?.Grid0;
    const bytes = Array.isArray(raw)
      ? Buffer.from(raw as number[])
      : raw !== null && typeof raw === "object" && Array.isArray((raw as { data?: unknown }).data)
        ? Buffer.from((raw as { data: number[] }).data)
        : undefined;
    return { payload: bytes === undefined ? "" : `${bytes.toString("base64")}\r\n\r\n`, terminal };
  }
  if (grid) {
    if (Array.isArray(grid)) return { payload: grid.map((entry) => entry === null || entry === undefined || entry === "" ? "\r\n" : String(entry)).join("\r\n"), terminal };
    return { payload: String(grid), terminal };
  }
  const { zzbytes: _zzbytes, zzkeyByte: _zzkeyByte, ...rest } = frame;
  return { payload: JSON.stringify(uppercaseRecordKeys(rest)), terminal };
}

function parseGridVersion(value: string): number | undefined {
  const match = /^[\t ]*\+?(\d+)$/.exec(value);
  if (match?.[1] === undefined) return undefined;
  const version = Number(match[1]);
  return Number.isSafeInteger(version) && version >= 0 && version <= 0xffffffff ? version : undefined;
}

function lookupValue(values: Record<string, string>, key: string): string {
  const wanted = key.toUpperCase();
  for (const [candidate, value] of Object.entries(values)) if (candidate.toUpperCase() === wanted) return value;
  return "";
}

function writeJson(response: ServerResponse, value: unknown, statusCode = 200): void {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8", "content-length": body.length });
  response.end(body);
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_SIZE) {
        request.pause();
        reject(new RequestTooLargeError("request body exceeds 16 MiB"));
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.once("end", () => resolve(Buffer.concat(chunks)));
    request.once("error", reject);
  });
}

function cleanResponseHeaders(headers: IncomingHttpHeaders): Record<string, string | string[]> {
  const output: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || ["content-encoding", "content-length", "transfer-encoding", "connection"].includes(key.toLowerCase())) continue;
    output[key] = value;
  }
  return output;
}

function decodeResponseBody(data: Buffer, encoding: string | undefined): Buffer {
  if (encoding === undefined) return data;
  const normalized = encoding.toLowerCase().split(",")[0].trim();
  if (normalized === "gzip") return gunzipSync(data);
  if (normalized === "deflate") return inflateSync(data);
  return data;
}

function uppercaseJsonKeys(data: Buffer, contentType: string | string[] | undefined): Buffer {
  const header = Array.isArray(contentType) ? contentType.join(",") : contentType ?? "";
  if (/application\/binary/i.test(header) || /charset\s*=\s*gbk/i.test(header)) return data;
  try {
    const parsed: unknown = JSON.parse(data.toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return data;
    const output: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) output[key.toUpperCase()] = value;
    return Buffer.from(JSON.stringify(output), "utf8");
  } catch {
    return data;
  }
}

function substituteRequestUrl(input: string, requestUrl: string): string {
  return input.replace(/\$\(url\)|\(\$url\)|%28\$url%29|%28%24url%29/gi, requestUrl);
}

function cacheKeyFor(requestUrl: string): string {
  const request = new URL(requestUrl, "http://local-forwarder.invalid");
  const requestedPath = request.searchParams.get("url") ?? request.pathname;
  if (requestedPath.split(/[\\/]/).some((segment) => segment === "..")) throw new Error("invalid cached resource path");
  const pathOnly = new URL(requestedPath, "http://local-forwarder.invalid").pathname;
  const normalized = pathOnly.replace(/^\/+/, "");
  if (normalized.length === 0 || normalized === "." || normalized.includes("\\")) throw new Error("invalid cached resource path");
  return normalized.toLowerCase().endsWith(".d") ? normalized : `${normalized}.d`;
}

function normalizeClientAddress(address: string | undefined): string | undefined {
  if (address === undefined) return undefined;
  let normalized = address.toLowerCase();
  if (normalized.startsWith("[") && normalized.endsWith("]")) normalized = normalized.slice(1, -1);
  if (!normalized.includes(":")) return normalized;

  let canonical: string;
  try {
    canonical = new URL(`http://[${normalized}]/`).hostname.slice(1, -1).toLowerCase();
  } catch {
    return normalized;
  }
  if (!canonical.startsWith("::ffff:")) return canonical;

  const mapped = canonical.slice("::ffff:".length);
  if (mapped.includes(".")) return mapped;
  const words = mapped.split(":");
  if (words.length !== 2 || words.some((word) => !/^[\da-f]{1,4}$/.test(word))) return canonical;
  const high = Number.parseInt(words[0]!, 16);
  const low = Number.parseInt(words[1]!, 16);
  return `${high >>> 8}.${high & 0xff}.${low >>> 8}.${low & 0xff}`;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

async function projectPathInfo(root: string, relative: string, restrictSymlinks: boolean): Promise<{ absolute: string; details: Awaited<ReturnType<typeof stat>> } | undefined> {
  const candidate = path.resolve(root, relative || ".");
  if (!isInsideRoot(root, candidate)) throw new Error("project path escapes configured directory");
  let absolute: string;
  try {
    absolute = await realpath(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
  if (restrictSymlinks && !isInsideRoot(root, absolute)) throw new Error("project path escapes configured directory");
  const details = await stat(absolute);
  return { absolute, details };
}

function isClientAllowed(request: IncomingMessage, options: HttpProxyOptions): boolean {
  if (options.allowAnyClient === true || options.allowedClientIps === undefined) return true;
  const remoteAddress = normalizeClientAddress(request.socket.remoteAddress);
  if (remoteAddress === undefined) return false;
  return options.allowedClientIps.some((address) => normalizeClientAddress(address) === remoteAddress);
}

function isHscommTcpRoute(url: URL, requestUrl: string, body: Buffer, defaultDocument: string | undefined): boolean {
  if (url.pathname === "/reqxml" || url.pathname === "/login") return true;
  if (url.pathname.toLowerCase() === "/loadbalance.dll") return true;

  const document = defaultDocument?.replace(/^\/+/, "").toLowerCase();
  const isDefaultDocumentPath = document !== undefined && document.length > 0 && url.pathname.toLowerCase() === `/${document}`;
  if (url.pathname !== "/" && !isDefaultDocumentPath) return false;
  return uppercaseParams(parseParams(requestUrl, body)).ACTION !== undefined;
}

function isWithinHttpDirectory(pathname: string, directories: string[]): boolean {
  const requested = pathname.toLowerCase();
  return directories.some((directory) => {
    const prefix = directory.endsWith("/") ? directory : `${directory}/`;
    return prefix === "/" || requested === prefix.slice(0, -1) || requested.startsWith(prefix.toLowerCase());
  });
}

async function caseInsensitiveProjectPathInfo(root: string, relative: string, restrictSymlinks: boolean): Promise<{ absolute: string; details: Awaited<ReturnType<typeof stat>> } | undefined> {
  const exact = await projectPathInfo(root, relative, restrictSymlinks).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw error;
  });
  if (exact !== undefined) return exact;

  let current = root;
  for (const segment of relative.split("/").filter(Boolean)) {
    if (segment === "." || segment === "..") return undefined;
    const direct = path.join(current, segment);
    if (await stat(direct).then(() => true, () => false)) {
      current = direct;
      continue;
    }
    const entries = await readdir(current, { withFileTypes: true }).catch(() => undefined);
    const match = entries?.find((entry) => entry.name.toLowerCase() === segment.toLowerCase());
    if (match === undefined) return undefined;
    current = path.join(current, match.name);
  }
  const candidate = path.resolve(current);
  if (!isInsideRoot(root, candidate)) return undefined;
  const absolute = await realpath(candidate).catch(() => undefined);
  if (absolute === undefined || (restrictSymlinks && !isInsideRoot(root, absolute))) return undefined;
  return { absolute, details: await stat(absolute) };
}

function writeHscommStaticNotFound(response: ServerResponse, pathname: string): void {
  const body = Buffer.from(`<HTML><HEAD><TITLE>404 Not Found</TITLE></HEAD><BODY><H1>404 Not Found</H1>The requested URL ${pathname} was not found on this server.<P></BODY></HTML>\r\n`);
  response.sendDate = false;
  response.writeHead(404, { "content-type": "text/html", "content-length": body.length });
  response.end(body);
}

export class HttpProxy {
  private readonly options: HttpProxyOptions;
  private mockRules: MockRule[];
  private readonly localValues: Record<string, string>;
  private readonly mapValues: Record<string, string>;
  private readonly fileValues: Record<string, string>;
  private readonly accounts: Record<string, Record<string, string>>;
  private server: http.Server | undefined;
  private readonly outboundRequests = new Set<http.ClientRequest>();
  /** 静态文件及其派生转换结果的进程内 LRU 缓存。 */
  private readonly staticAssets = new LruBufferCache(STATIC_ASSET_CACHE_BYTES);
  /** 正在加载的静态资源；相同 key 的并发请求共享同一次读取和转换。 */
  private readonly staticAssetLoads = new Map<string, Promise<Buffer>>();
  /** 项目目录的 realpath 结果；目录恢复后失败缓存会自动清除以便重试。 */
  private projectRootPromise: Promise<string> | undefined;
  private stats: HttpProxyStats = { requestCount: 0, successCount: 0, totalDurationMs: 0, tcpConnections: 0 };

  public constructor(options: HttpProxyOptions) {
    this.options = options;
    this.mockRules = cloneMockRules(options.mockRules ?? []);
    this.localValues = asMutable(options.localValues);
    this.mapValues = asMutable(options.mapValues);
    this.fileValues = asMutable(options.fileValues);
    this.accounts = options.accounts ?? {};
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0) throw new Error("timeoutMs must be non-negative");
  }

  public async start(): Promise<HttpProxyAddress> {
    if (this.server !== undefined) {
      const address = this.server.address();
      if (address && typeof address !== "string") return { host: address.address, port: address.port };
    }
    const server = http.createServer((request, response) => void this.handle(request, response));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: this.options.bindHost, port: this.options.port }, () => resolve());
    }).catch((error) => {
      this.server = undefined;
      server.close();
      throw error;
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("HTTP server did not provide an address");
    return { host: address.address, port: address.port };
  }

  public async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const outbound of this.outboundRequests) outbound.destroy();
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  public getStats(): HttpProxyStats {
    return { ...this.stats };
  }

  public getValues(): { localValues: Record<string, string>; mapValues: Record<string, string>; fileValues: Record<string, string> } {
    return { localValues: this.localValues, mapValues: this.mapValues, fileValues: this.fileValues };
  }

  /** 获取并复用项目根目录的 realpath 结果，避免每个静态请求重复解析路径。 */
  private projectRoot(): Promise<string> {
    if (this.projectRootPromise === undefined) {
      const projectPath = this.options.projectPath;
      if (projectPath === undefined) return Promise.reject(new Error("project path is not configured"));
      this.projectRootPromise = realpath(projectPath).catch((error) => {
        // 目录暂时不可用时不能缓存失败结果，否则恢复后仍会持续返回旧错误。
        this.projectRootPromise = undefined;
        throw error;
      });
    }
    return this.projectRootPromise;
  }

  /**
   * 读取静态资源并写入 LRU 缓存；同一 key 的并发加载共享 Promise。
   * 仅成功结果会进入缓存，失败不会留下永久 in-flight 记录。
   */
  private async cachedAsset(key: string, loader: () => Promise<Buffer>): Promise<Buffer> {
    const cached = this.staticAssets.get(key);
    if (cached !== undefined) return cached;
    const pending = this.staticAssetLoads.get(key);
    // 同一文件的高频并发请求只执行一次 readFile、解密和脚本重写。
    if (pending !== undefined) return pending;
    // 加载成功后直接进入共享 LRU；失败会由 finally 清理 in-flight 记录。
    const load = (async () => {
      const data = await loader();
      this.staticAssets.set(key, data);
      return data;
    })();
    this.staticAssetLoads.set(key, load);
    try {
      return await load;
    } finally {
      // 只有仍对应当前加载时才删除，防止后续同 key 任务被误清理。
      if (this.staticAssetLoads.get(key) === load) this.staticAssetLoads.delete(key);
    }
  }

  public deleteFileValue(filename: string): void {
    const wanted = filename.toUpperCase();
    for (const key of Object.keys(this.fileValues)) {
      if (key.toUpperCase() === wanted) delete this.fileValues[key];
    }
  }

  public clearFileValues(): void {
    for (const key of Object.keys(this.fileValues)) delete this.fileValues[key];
    this.options.onFileValuesChanged?.({ ...this.fileValues });
  }

  public setFileValue(filename: string, value: string): void {
    const normalized = filename.toUpperCase();
    for (const key of Object.keys(this.fileValues)) {
      if (key.toUpperCase() === normalized) delete this.fileValues[key];
    }
    this.fileValues[normalized] = value;
    this.options.onFileValuesChanged?.({ ...this.fileValues });
  }

  public setMapValues(values: Record<string, string>): void {
    for (const key of Object.keys(this.mapValues)) delete this.mapValues[key];
    Object.assign(this.mapValues, values);
  }

  public setMockRules(rules: MockRule[]): void {
    this.mockRules = cloneMockRules(rules);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const started = Date.now();
    const requestType = requestTypeFor(request);
    const requestPath = requestPathFor(request.url);
    const longLived = isLongLivedRequest(request, requestPath);
    const shouldRecord = shouldRecordRequest(requestType, requestPath, this.options.logAllRequests);
    // 只有需要记录日志的请求才替换 write/end；普通静态请求不承担响应体复制成本。
    let responseCapture = !longLived && this.options.onLog !== undefined && shouldRecord ? captureResponse(response) : undefined;
    this.stats.requestCount += 1;
    let requestBody: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let statusCode = 500;
    let matchedMock: MockRule | undefined;
    try {
      if (!isClientAllowed(request, this.options)) {
        request.resume();
        statusCode = 403;
        writeJson(response, { error: "client address is not allowed" }, statusCode);
        return;
      }
      const body = await readBody(request);
      requestBody = body;
      const url = new URL(request.url ?? "/", "http://local-forwarder.invalid");
      // 只匹配一次 Mock；后续捕获响应和实际写入 Mock 响应复用同一结果。
      const mockCandidate = this.mockRules.length === 0
        ? undefined
        : matchMockRule(this.mockRules, request.method ?? "GET", url.pathname, isReqxmlMockPath(url.pathname) ? parseParams(request.url ?? "/", body) : undefined);
      // Mock 命中本身需要写入日志，即使请求未命中 logAllRequests 也要采集响应体。
      if (responseCapture === undefined && !longLived && this.options.onLog !== undefined && mockCandidate !== undefined) {
        responseCapture = captureResponse(response);
      }
      const actionResponse = legacyActionResponse(request.url ?? "/", request.headers.host);
      if (longLived) {
        await this.handleSse(request.url ?? "/reqsse", body, response, request.headers);
        statusCode = response.statusCode;
      } else if (actionResponse !== undefined) {
        if (actionResponse.location !== undefined) {
          response.writeHead(actionResponse.statusCode, { location: actionResponse.location });
          response.end();
        } else if (actionResponse.body !== undefined) {
          response.writeHead(actionResponse.statusCode, { "content-type": "text/html" });
          response.end(actionResponse.body);
        } else {
          response.writeHead(actionResponse.statusCode);
          response.end();
        }
        statusCode = actionResponse.statusCode;
      } else if (url.pathname === "/reqlocal") {
        writeJson(response, Object.fromEntries(Object.keys(parseParams(request.url ?? "/", body)).map((key) => [key.toUpperCase(), lookupValue(this.localValues, key)])));
        statusCode = 200;
      } else if (url.pathname === "/reqsavemap" || url.pathname === "/reqreadmap") {
        const params = uppercaseParams(parseParams(request.url ?? "/", body));
        if (url.pathname === "/reqsavemap") {
          Object.assign(this.mapValues, params);
          this.options.onMapValuesChanged?.({ ...this.mapValues });
          writeJson(response, { ERRORNO: "0" });
        } else {
          writeJson(response, Object.fromEntries(Object.keys(params).map((key) => [key, lookupValue(this.mapValues, key)])));
        }
        statusCode = 200;
      } else if (url.pathname === "/reqsavefile" || url.pathname === "/reqreadfile") {
        const filename = url.searchParams.get("filename") ?? "";
        if (!filename || filename.includes("/") || filename.includes("\\") || filename === "." || filename === "..") {
          writeJson(response, { error: "invalid filename" }, 400);
        } else if (url.pathname === "/reqsavefile") {
          this.fileValues[filename.toUpperCase()] = body.toString("utf8");
          this.options.onFileValuesChanged?.({ ...this.fileValues });
          writeJson(response, { ERRORNO: "0" });
        } else {
          const value = this.fileValues[filename.toUpperCase()] ?? "";
          response.writeHead(200, { "content-type": "application/octet-stream" });
          response.end(value);
        }
        statusCode = response.statusCode;
      } else if ((matchedMock = mockCandidate) !== undefined) {
        await writeMockResponse(response, request.method ?? "GET", matchedMock);
        statusCode = matchedMock.status;
      } else if (isHscommTcpRoute(url, request.url ?? "/", body, this.options.defaultDocument)) {
        await this.handleTcp(request.url ?? "/reqxml", body, response, url.pathname === "/login", request.method ?? "GET", request.headers);
        statusCode = response.statusCode;
      } else if (this.options.httpDirectories !== undefined
        ? await this.serveHscommStaticFile(request, response)
        : await this.serveProjectFile(request, response)) {
        statusCode = response.statusCode;
      } else {
        await this.forward(request, response, body);
        statusCode = response.statusCode;
      }
      if (statusCode >= 200 && statusCode < 500) this.stats.successCount += 1;
    } catch (error) {
      statusCode = error instanceof RequestTooLargeError ? 413 : 500;
      if (!response.headersSent) writeJson(response, { error: error instanceof Error ? error.message : "request failed" }, statusCode);
    } finally {
      const durationMs = Date.now() - started;
      this.stats.totalDurationMs += durationMs;
      if (!longLived && responseCapture !== undefined && (matchedMock !== undefined || shouldRecord)) {
        this.options.onLog?.({ timestamp: new Date().toISOString(), level: statusCode >= 500 ? "error" : "info", message: `${request.method ?? "GET"} ${request.url ?? "/"}`, direction: "inbound", protocol: "http", statusCode, durationMs, requestType: requestType ?? "http", requestPath, requestParams: requestParamsFor(request, requestBody), responseData: responseDataFor(response, responseCapture), ...(matchedMock === undefined ? {} : { mockRuleId: matchedMock.id, mockRuleName: matchedMock.name }) });
      }
    }
  }

  private async handleSse(route: string, body: Buffer, response: ServerResponse, headers: IncomingHttpHeaders): Promise<void> {
    const bridge = this.options.tcpBridge;
    if (bridge?.requestStream === undefined) {
      writeJson(response, { error: "TCP bridge is unavailable" }, 502);
      return;
    }
    const substituted = substituteVariables(new URLSearchParams(parseParams(route, body)).toString(), this.localValues);
    const params = Object.fromEntries(new URLSearchParams(substituted).entries());
    const targets = (this.options.tcpTargets ?? []).filter((target) => target.enabled);
    const target = targets[Number(uppercaseParams(params).REQLINKTYPE ?? 0)] ?? targets[0];
    if (target === undefined) {
      writeJson(response, { error: "TCP target is unavailable" }, 502);
      return;
    }
    if (target.transport === "http") {
      writeJson(response, { error: "SSE streaming requires a TCP target" }, 502);
      return;
    }
    const binary = headers["tztcontenttype"] === "application/octet-stream";
    let headersSent = false;
    const ensureHeaders = () => {
      if (headersSent) return;
      headersSent = true;
      response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-store", connection: "keep-alive" });
    };
    let stream: TcpBridgeStream | undefined;
    let canceled = false;
    const cancelStream = () => {
      canceled = true;
      stream?.cancel();
    };
    response.once("close", cancelStream);
    try {
      stream = await bridge.requestStream({ host: target.host, port: target.port }, params, (frame) => {
        this.captureLocalValues(frame);
        const { payload, terminal } = sseFramePayload(frame, binary);
        if (payload.length === 0 && !terminal) return true;
        ensureHeaders();
        if (payload.length > 0) response.write(payload);
        if (terminal) {
          response.end();
          return false;
        }
        return true;
      });
      if (canceled) {
        stream.cancel();
        return;
      }
      await stream.done;
      if (!response.writableEnded && !response.destroyed) {
        ensureHeaders();
        response.end();
      }
    } catch (error) {
      if (!headersSent) writeJson(response, { error: error instanceof Error ? error.message : "TCP stream failed" }, /timeout/i.test(String(error)) ? 504 : 502);
      else if (!response.writableEnded) response.end();
    }
  }

  private async handleTcp(route: string, body: Buffer, response: ServerResponse, login = false, method = "GET", headers: IncomingHttpHeaders = {}): Promise<void> {
    let params = parseParams(route, body);
    if (!login) {
      const substituted = substituteVariables(new URLSearchParams(params).toString(), this.localValues);
      params = Object.fromEntries(new URLSearchParams(substituted).entries());
    }
    const normalizedParams = uppercaseParams(params);
    if (normalizedParams.ACTION === "3010") {
      await this.handleAjaxGrid(normalizedParams, response);
      return;
    }
    if (login) {
      const type = normalizedParams.TYPE ?? "ptjy";
      Object.assign(params, this.accounts[type] ?? {});
      params.REQLINKTYPE = "1";
      const substituted = substituteVariables(new URLSearchParams(params).toString(), this.localValues);
      params = Object.fromEntries(new URLSearchParams(substituted).entries());
    }
    if (this.options.localService !== undefined) {
      const intercepted = this.options.localService.intercept(params, { login });
      if ("response" in intercepted) {
        writeJson(response, intercepted.response);
        return;
      }
      params = intercepted.params;
      if (intercepted.route !== undefined) {
        const routeTarget = intercepted.route;
        if (routeTarget.transport === "http") {
          await this.forwardReqxmlOverHttp(
            {
              id: "local-service",
              name: "local-service",
              host: routeTarget.host,
              port: routeTarget.port,
              transport: "http",
              enabled: true,
            },
            route,
            params,
            response,
            method,
            headers,
            login,
          );
          return;
        }
        if (this.options.tcpBridge === undefined) return writeJson(response, { error: "TCP bridge is unavailable" }, 502);
        try {
          const result = await this.options.tcpBridge.request({ host: routeTarget.host, port: routeTarget.port }, params);
          const normalized = uppercaseRecordKeys(result);
          this.captureLocalValues(normalized);
          writeJson(response, normalized);
        } catch (error) {
          writeJson(response, { error: error instanceof Error ? error.message : "TCP request failed" }, /timeout/i.test(String(error)) ? 504 : 502);
        }
        return;
      }
    }
    const targets = (this.options.tcpTargets ?? []).filter((target) => target.enabled);
    const rawLinkType = uppercaseParams(params).REQLINKTYPE?.trim();
    const index = rawLinkType === undefined || rawLinkType === "" ? undefined : Number(rawLinkType);
    const tradeTarget = targets.find((candidate) => candidate.id.toLowerCase() === "jy" || candidate.name.toLowerCase() === "jy")
      ?? targets[1]
      ?? targets[0];
    const target = index !== undefined && Number.isInteger(index) && index >= 0
      ? targets[index] ?? tradeTarget
      : tradeTarget;
    if (target === undefined) return writeJson(response, { error: "TCP target is unavailable" }, 502);
    if (target.transport === "http") {
      await this.forwardReqxmlOverHttp(target, route, params, response, method, headers, login);
      return;
    }
    if (this.options.tcpBridge === undefined) return writeJson(response, { error: "TCP bridge is unavailable" }, 502);
    try {
      const result = await this.options.tcpBridge.request({ host: target.host, port: target.port }, params);
      const normalized = uppercaseRecordKeys(result);
      this.captureLocalValues(normalized);
      writeJson(response, normalized);
    } catch (error) {
      writeJson(response, { error: error instanceof Error ? error.message : "TCP request failed" }, /timeout/i.test(String(error)) ? 504 : 502);
    }
  }

  private async handleAjaxGrid(params: Record<string, string>, response: ServerResponse): Promise<void> {
    const changed: string[] = [];
    let root: string | undefined;
    if (this.options.projectPath !== undefined) {
      try {
        root = await realpath(path.join(this.options.projectPath, "download"));
      } catch {
        root = undefined;
      }
    }

    for (const line of (params.GRID ?? "").split(/\r\n|\r|\n/)) {
      if (line.length === 0) continue;
      const separator = line.lastIndexOf("=");
      if (separator <= 0) continue;
      const requestedPath = line.slice(0, separator);
      const expectedVersion = parseGridVersion(line.slice(separator + 1));
      let changedFile = true;
      if (root !== undefined && expectedVersion !== undefined) {
        try {
          const info = await caseInsensitiveProjectPathInfo(root, requestedPath.replace(/^\/+/, ""), true);
          if (info?.details.isFile() && info.details.size >= 4) {
            const size = Number(info.details.size);
            if (Number.isSafeInteger(size)) {
              const handle = await open(info.absolute, "r");
              try {
                const trailer = Buffer.alloc(4);
                const { bytesRead } = await handle.read(trailer, 0, trailer.length, size - trailer.length);
                changedFile = bytesRead !== trailer.length || trailer.readUInt32LE(0) !== expectedVersion;
              } finally {
                await handle.close();
              }
            }
          }
        } catch {
          changedFile = true;
        }
      }
      if (changedFile) changed.push(`${requestedPath}|`);
    }

    const output: Record<string, unknown> = {};
    if (changed.length > 0) output.Grid0 = changed;
    output.ErrorNo = String(changed.length);
    output.Action = "3010";
    writeJson(response, uppercaseRecordKeys(output));
  }

  private async forwardReqxmlOverHttp(target: NonNullable<HttpProxyOptions["tcpTargets"]>[number], route: string, params: Record<string, string>, response: ServerResponse, method: string, headers: IncomingHttpHeaders, login: boolean): Promise<void> {
    const requestUrl = new URL(route, "http://local-forwarder.invalid");
    const requestPath = login ? "/reqxml" : requestUrl.pathname;
    const basePath = target.basePath ?? "";
    const targetPath = `${basePath}${requestPath.startsWith("/") ? requestPath : `/${requestPath}`}`;
    const query = new URLSearchParams(params).toString();
    const outgoingPath = method === "GET" && query.length > 0 ? `${targetPath}?${query}` : targetPath;
    const outgoingHeaders = { ...headers, host: target.host };
    delete outgoingHeaders.connection;
    delete outgoingHeaders["content-length"];
    if (method !== "GET") {
      outgoingHeaders["content-type"] ??= "application/x-www-form-urlencoded";
      outgoingHeaders["content-length"] = String(Buffer.byteLength(query));
    }
    const client = target.protocol === "https" ? https : http;
    await new Promise<void>((resolve) => {
      const outbound = this.trackOutbound(client.request({ hostname: target.host, port: target.port, path: outgoingPath, method, headers: outgoingHeaders, rejectUnauthorized: false }, (upstream) => {
        void this.relayUpstreamResponse(upstream, response).then(() => {
          if (!settled) {
            settled = true;
            resolve();
          }
        }, (error: unknown) => finish(error instanceof UpstreamRelayError ? error.statusCode : 502, error instanceof Error ? error.message : "upstream request failed"));
        upstream.once("error", () => finish(502, "upstream request failed"));
        upstream.once("aborted", () => finish(502, "upstream request failed"));
      }));
      let settled = false;
      const finish = (status: number, message: string) => {
        if (settled) return;
        settled = true;
        outbound.destroy();
        if (!response.headersSent) writeJson(response, { error: message }, status);
        resolve();
      };
      outbound.once("error", () => finish(502, "upstream request failed"));
      outbound.setTimeout(this.options.timeoutMs, () => finish(504, "upstream request timeout"));
      if (method !== "GET") outbound.write(query);
      outbound.end();
    });
  }

  private captureLocalValues(value: unknown): void {
    let record: Record<string, unknown> | undefined;
    if (Buffer.isBuffer(value)) {
      try { record = JSON.parse(value.toString("utf8")) as Record<string, unknown>; } catch { return; }
    } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      record = value as Record<string, unknown>;
    }
    if (record === undefined) return;
    const normalized = uppercaseParams(Object.fromEntries(Object.entries(record).filter(([, entry]) => typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean").map(([key, entry]) => [key, String(entry)])));
    if (!hasSuccessfulLoginErrorNo(normalized)) return;
    let changed = false;
    let captured: Record<string, string> = {};
    if (normalized.ACTION === "100") {
      for (const [key, entry] of Object.entries(normalized)) {
        if (this.localValues[key] !== entry) { this.localValues[key] = entry; changed = true; }
        captured[key] = entry;
      }
    } else if (normalized.TOKEN !== undefined && this.localValues.TOKEN !== normalized.TOKEN) {
      this.localValues.TOKEN = normalized.TOKEN;
      changed = true;
      captured.TOKEN = normalized.TOKEN;
    }
    if (changed) {
      this.options.onLoginValuesChanged?.({ ...captured });
      this.options.onLocalValuesChanged?.({ ...this.localValues });
    }
  }

  private async serveProjectFile(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    if (!this.options.projectPath) return false;
    const method = request.method ?? "GET";
    const requestUrl = request.url ?? "/";
    let root: string;
    try {
      root = await this.projectRoot();
    } catch {
      return false;
    }
    const pathname = decodeURIComponent(new URL(requestUrl, "http://local-forwarder.invalid").pathname);
    const restrictProjectPaths = this.options.restrictProjectPaths === true;
    if ((restrictProjectPaths && pathname.includes("\\")) || pathname.split("/").some((segment) => segment === "..")) {
      if (restrictProjectPaths) {
        writeJson(response, { error: "project path escapes configured directory" }, 403);
        return true;
      }
      throw new Error("project path escapes configured directory");
    }
    const relative = pathname.replace(/^\/+/, "");
    const restrictSymlinks = restrictProjectPaths;
    const directory = await projectPathInfo(root, relative, restrictSymlinks);
    const cacheResource = async (cachePath: string): Promise<boolean> => {
      if (
        this.options.allowStaticCacheFallback !== true ||
        this.options.cache === undefined ||
        this.options.cacheConfig?.autoDownload !== true ||
        (method !== "GET" && method !== "HEAD")
      ) return false;
      await this.serveCachedResource(request, response, cachePath);
      return true;
    };
    const encodedCachePath = (value: string) => `/${value.split("/").filter(Boolean).map((segment) => encodeURIComponent(segment)).join("/")}`;

    const sendFile = async (sourceRelative: string): Promise<boolean> => {
      const candidates = [sourceRelative, `${sourceRelative}.d`];
      for (const candidate of candidates) {
        const info = await projectPathInfo(root, candidate, restrictSymlinks);
        if (info === undefined || !info.details.isFile()) continue;
        const requestedEncodedPath = relative.toLowerCase().endsWith(".d");
        const resolvedEncodedFallback = candidate !== sourceRelative;
        const encoded = candidate.toLowerCase().endsWith(".d");
        const shouldDecode = encoded && this.options.cacheCodec !== undefined && (this.options.decodeStaticDResources === true || requestedEncodedPath || resolvedEncodedFallback);
        const shouldRewrite = !encoded || this.options.cacheCodec !== undefined;
        // 文件版本和转换开关共同组成缓存键，文件变化或配置切换后不会复用旧结果。
        const cacheKey = `${info.absolute}\0${info.details.mtimeMs}\0${info.details.size}\0${candidate}\0${shouldDecode ? 1 : 0}\0${shouldRewrite ? 1 : 0}`;
        // 磁盘读取、解密和脚本重写只在缓存未命中时执行。
        const data = await this.cachedAsset(cacheKey, async () => {
          let loaded: Buffer = Buffer.from(await readFile(info.absolute));
          if (shouldDecode) loaded = Buffer.from(await decodeCachedResource(candidate, loaded, this.options.cacheCodec!, true));
          if (shouldRewrite) loaded = rewriteLegacyNavigationScript(candidate, loaded);
          return loaded;
        });
        const responseHeaders: Record<string, string | number> = {
          "content-type": contentTypeFor(sourceRelative),
          "content-length": data.length,
        };
        if (data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b) responseHeaders["content-encoding"] = "gzip";
        response.writeHead(200, responseHeaders);
        if (method === "HEAD" && this.options.headStaticResponses === true) response.end();
        else response.end(data);
        return true;
      }
      return false;
    };

    if (directory?.details.isFile()) return sendFile(relative);
    if (directory === undefined && relative !== "" && await sendFile(relative)) return true;

    let directoryRelative: string | undefined;
    if (directory?.details.isDirectory()) directoryRelative = relative;
    else if (relative === "" && directory?.details.isDirectory()) directoryRelative = "";
    if (directoryRelative === undefined) {
      if (relative !== "" && await cacheResource(requestUrl)) return true;
      return false;
    }

    const defaultDocument = this.options.defaultDocument ?? (directoryRelative === "" ? "index.html" : undefined);
    if (defaultDocument !== undefined) {
      const defaultRelative = path.posix.join(directoryRelative, defaultDocument);
      if (await sendFile(defaultRelative)) return true;
      if (await cacheResource(encodedCachePath(defaultRelative))) return true;
    }
    if (this.options.directoryListing !== true) return false;

    const directoryInfo = await projectPathInfo(root, directoryRelative, restrictSymlinks);
    if (directoryInfo === undefined || !directoryInfo.details.isDirectory()) return false;
    const entries = await readdir(directoryInfo.absolute, { withFileTypes: true });
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    const pathSegments = directoryRelative.split("/").filter(Boolean);
    const baseHref = `/${pathSegments.map((segment) => encodeURIComponent(segment)).join("/")}${pathSegments.length > 0 ? "/" : ""}`;
    const rows = entries
      .filter((entry) => !entry.isSymbolicLink())
      .map((entry) => {
        const name = `${entry.name}${entry.isDirectory() ? "/" : ""}`;
        const href = `${baseHref}${encodeURIComponent(entry.name)}${entry.isDirectory() ? "/" : ""}`;
        return `<li><a href="${escapeHtml(href)}">${escapeHtml(name)}</a></li>`;
      })
      .join("");
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>Index of /${escapeHtml(pathSegments.join("/"))}</title></head><body><h1>Index of /${escapeHtml(pathSegments.join("/"))}</h1><ul>${rows}</ul></body></html>`;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(html) });
    if (method === "HEAD" && this.options.headStaticResponses === true) response.end();
    else response.end(html);
    return true;
  }

  private async serveHscommStaticFile(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const method = request.method ?? "GET";
    if (method !== "GET" && method !== "HEAD") return false;
    if (!this.options.projectPath || !this.options.httpDirectories) return false;
    let root: string;
    try {
      root = await this.projectRoot();
    } catch {
      return false;
    }

    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(request.url ?? "/", "http://local-forwarder.invalid").pathname);
    } catch {
      writeJson(response, { error: "invalid request path" }, 400);
      return true;
    }
    if (pathname.includes("\\") || pathname.split("/").some((segment) => segment === "..")) {
      writeJson(response, { error: "project path escapes configured directory" }, 403);
      return true;
    }

    let relative: string;
    if (pathname === "/") {
      const defaultDocument = this.options.defaultDocument;
      if (defaultDocument === undefined || !isWithinHttpDirectory(`/${defaultDocument}`, this.options.httpDirectories)) return false;
      relative = defaultDocument;
    } else {
      if (!isWithinHttpDirectory(pathname, this.options.httpDirectories)) return false;
      relative = pathname.replace(/^\/+/, "");
    }
    if (relative === "" || relative.endsWith("/")) {
      writeHscommStaticNotFound(response, pathname);
      return true;
    }

    const info = await caseInsensitiveProjectPathInfo(root, relative, true);
    if (info === undefined || !info.details.isFile()) {
      writeHscommStaticNotFound(response, pathname);
      return true;
    }
    // mtime 和大小决定文件版本，内容更新后会自动生成新的缓存条目。
    const cacheKey = `${info.absolute}\0${info.details.mtimeMs}\0${info.details.size}\0hscomm`;
    const data = await this.cachedAsset(cacheKey, async () => Buffer.from(await readFile(info.absolute)));
    response.sendDate = false;
    response.writeHead(200, {
      "content-type": "application/binary",
      "content-length": data.length,
      "accept-ranges": "bytes",
      "last-modified": info.details.mtime.toUTCString(),
    });
    if (method === "HEAD") response.end();
    else response.end(data);
    return true;
  }

  /**
   * 将上游响应转发给客户端。
   * 小文本响应先缓冲，以便解压、统一 JSON key 大小写并捕获登录值；二进制或超过阈值的响应直接流式透传，避免大响应长期占用主进程内存。
   * @throws UpstreamRelayError 解压失败或上游中断时抛出，由 forward 转换为对应 5xx 响应。
   */
  private relayUpstreamResponse(upstream: IncomingMessage, response: ServerResponse): Promise<void> {
    const contentType = upstream.headers["content-type"];
    const contentEncoding = typeof upstream.headers["content-encoding"] === "string" ? upstream.headers["content-encoding"] : undefined;
    const contentLength = numericContentLength(upstream.headers);
    const configuredThreshold = this.options.responseBufferThresholdBytes;
    const threshold = Number.isFinite(configuredThreshold) && (configuredThreshold ?? 0) >= 0
      ? Math.floor(configuredThreshold!)
      : DEFAULT_RESPONSE_BUFFER_THRESHOLD_BYTES;
    const streamImmediately = isBinaryContentType(contentType) || (contentLength !== undefined && contentLength > threshold);

    return new Promise<void>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let streaming = false;
      /** 切换到流式模式时先发送响应头，再补发已缓冲的块，保证客户端看到完整字节流。 */
      const startStreaming = () => {
        if (streaming) return;
        streaming = true;
        response.writeHead(upstream.statusCode ?? 502, passThroughResponseHeaders(upstream.headers));
        for (const chunk of chunks) response.write(chunk);
        chunks.length = 0;
      };
      upstream.on("data", (chunk: Buffer) => {
        if (streaming) {
          response.write(chunk);
          return;
        }
        chunks.push(chunk);
        totalBytes += chunk.length;
        // 未知长度的文本流在累计超过阈值后立即切换，避免继续无界缓冲。
        if (streamImmediately || totalBytes > threshold) startStreaming();
      });
      upstream.once("end", () => {
        if (streaming) {
          response.end();
          resolve();
          return;
        }
        try {
          // 只有完整落入缓冲阈值的小响应才执行解压、JSON 重写和登录值捕获。
          const decoded = uppercaseJsonKeys(decodeResponseBody(Buffer.concat(chunks, totalBytes), contentEncoding), contentType);
          this.captureLocalValues(decoded);
          response.writeHead(upstream.statusCode ?? 502, cleanResponseHeaders(upstream.headers));
          response.end(decoded);
          resolve();
        } catch {
          reject(new UpstreamRelayError("upstream response decompression failed"));
        }
      });
      upstream.once("error", (error) => {
        // 已开始流式输出时无法再改写状态码，只能销毁下游响应以中止传输。
        if (streaming && !response.destroyed) response.destroy(error);
        reject(new UpstreamRelayError("upstream request failed"));
      });
      upstream.once("aborted", () => {
        // 上游提前中断时同样中止下游，避免客户端无限等待未完成的响应。
        if (streaming && !response.destroyed) response.destroy();
        reject(new UpstreamRelayError("upstream request failed"));
      });
    });
  }

  private async forward(request: IncomingMessage, response: ServerResponse, body: Buffer): Promise<void> {
    const originalUrl = request.url ?? "/";
    const substitutedUrl = substituteVariables(originalUrl, this.localValues);
    const rule = matchRule(substitutedUrl, this.options.rules);
    if (rule === undefined) {
      if (this.options.httpDirectories !== undefined) {
        const pathname = decodeURIComponent(new URL(originalUrl, "http://local-forwarder.invalid").pathname);
        writeHscommStaticNotFound(response, pathname);
        return;
      }
      return writeJson(response, { error: "No forwarding rule matched" }, 404);
    }
    const target = parseTarget(substituteVariables(rule.target, this.localValues));
    if (target.protocol === "tcp") return writeJson(response, { error: "TCP target requires /reqxml" }, 502);
    if (this.options.cache !== undefined && this.options.cacheConfig?.autoDownload === true && request.method === "GET" && rule.rewrite?.toLowerCase().includes(".d")) {
      await this.serveCachedResource(request, response, substitutedUrl);
      return;
    }
    const outgoingBody = body.length === 0
      ? body
      : Buffer.from(substituteVariables(body.toString("utf8"), this.localValues), "utf8");
    const outgoingPath = rule.rewrite === undefined ? substitutedUrl : substituteRequestUrl(substituteVariables(rule.rewrite, this.localValues), substitutedUrl);
    const targetPath = target.pathname === "/" ? outgoingPath : `${target.pathname.replace(/\/$/, "")}${outgoingPath.startsWith("/") ? outgoingPath : `/${outgoingPath}`}`;
    const requestHeaders = { ...request.headers };
    delete requestHeaders.connection;
    if (outgoingBody.length > 0) requestHeaders["content-length"] = String(outgoingBody.length);
    const client = target.protocol === "https" ? https : http;
    await new Promise<void>((resolve) => {
      const outbound = this.trackOutbound(client.request({ hostname: target.hostname, port: target.port, path: `${targetPath}${target.search}`, method: request.method, headers: requestHeaders, rejectUnauthorized: false }, (upstream) => {
        // 中继结果与上游错误共享 settled，确保流式读取和连接错误不会重复写响应。
        void this.relayUpstreamResponse(upstream, response).then(() => {
          if (!settled) {
            settled = true;
            resolve();
          }
        }, (error: unknown) => finish(error instanceof UpstreamRelayError ? error.statusCode : 502, error instanceof Error ? error.message : "upstream request failed"));
        upstream.once("error", () => finish(502, "upstream request failed"));
        upstream.once("aborted", () => finish(502, "upstream request failed"));
      }));
      let settled = false;
      const finish = (status: number, message: string) => {
        if (settled) return;
        settled = true;
        outbound.destroy();
        if (!response.headersSent) writeJson(response, { error: message }, status);
        resolve();
      };
      outbound.once("error", () => finish(502, "upstream request failed"));
      outbound.setTimeout(this.options.timeoutMs, () => finish(504, "upstream request timeout"));
      if (outgoingBody.length > 0) outbound.write(outgoingBody);
      outbound.end();
    });
  }

  /** 读取或下载资源缓存，按文件版本和解密开关缓存派生结果后返回给静态请求。 */
  private async serveCachedResource(request: IncomingMessage, response: ServerResponse, requestUrl: string): Promise<void> {
    const cache = this.options.cache;
    const cacheConfig = this.options.cacheConfig;
    if (cache === undefined || cacheConfig === undefined || cacheConfig.downloadTarget.length === 0) {
      throw new Error("resource cache download target is not configured");
    }
    const cacheKey = cacheKeyFor(requestUrl);
    const target = parseTarget(cacheConfig.downloadTarget);
    if (target.protocol === "tcp") throw new Error("resource cache download target must use HTTP or HTTPS");
    if (target.pathname !== "/" && !target.pathname.toLowerCase().startsWith("/download")) {
      throw new Error("resource cache download target must use the /download prefix");
    }
    const prefix = target.pathname === "/" ? "/download" : target.pathname.replace(/\/$/, "");
    const result = await cache.getOrDownload(cacheKey, async () => this.downloadResource(target, `${prefix}/${cacheKey}`));
    // 版本号来自源文件 mtime/size；解密配置变化时也必须生成新的派生缓存键。
    const transformedKey = `${cacheKey}\0${cacheConfig.decryptEnabled ? 1 : 0}\0${result.version ?? ""}`;
    let data: Buffer;
    try {
      /** 在派生缓存未命中时执行解密和导航脚本重写。 */
      const transform = async () => {
        let transformed: Buffer;
        if (cacheConfig.decryptEnabled) {
          if (this.options.cacheCodec === undefined) throw new Error("resource cache codec is unavailable");
          transformed = await decodeCachedResource(cacheKey, result.data, this.options.cacheCodec, true);
        } else {
          transformed = Buffer.from(result.data);
        }
        if (!cacheKey.toLowerCase().endsWith(".d") || cacheConfig.decryptEnabled) transformed = rewriteLegacyNavigationScript(cacheKey, transformed);
        return transformed;
      };
      // 没有版本信息时无法可靠失效，宁可每次转换也不复用可能过期的派生结果。
      data = result.version === undefined ? await transform() : await this.cachedAsset(transformedKey, transform);
    } catch (error) {
      // 转换失败通常意味着源缓存损坏，同时清理派生项和源文件以便下次重新下载。
      this.staticAssets.delete(transformedKey);
      await cache.remove(cacheKey).catch(() => undefined);
      throw error;
    }
    response.writeHead(200, { "content-type": contentTypeFor(cacheKey), "content-length": data.length });
    if (request.method === "HEAD") response.end();
    else response.end(data);
  }

  private downloadResource(target: ReturnType<typeof parseTarget>, resourcePath: string): Promise<Buffer> {
    const client = target.protocol === "https" ? https : http;
    return new Promise((resolve, reject) => {
      const outbound = this.trackOutbound(client.request({ hostname: target.hostname, port: target.port, path: resourcePath, method: "GET", rejectUnauthorized: false }, (upstream) => {
        const chunks: Buffer[] = [];
        upstream.on("data", (chunk: Buffer) => chunks.push(chunk));
        upstream.once("end", () => {
          if (upstream.statusCode !== 200) {
            reject(new Error(`resource download failed with status ${upstream.statusCode ?? "unknown"}`));
            return;
          }
          resolve(Buffer.concat(chunks));
        });
        upstream.once("error", reject);
        upstream.once("aborted", () => reject(new Error("resource download aborted")));
      }));
      outbound.once("error", reject);
      outbound.setTimeout(this.options.timeoutMs, () => {
        outbound.destroy();
        reject(new Error("resource download timeout"));
      });
      outbound.end();
    });
  }

  private trackOutbound(request: http.ClientRequest): http.ClientRequest {
    this.outboundRequests.add(request);
    request.once("close", () => this.outboundRequests.delete(request));
    return request;
  }
}

function contentTypeFor(relativePath: string): string {
  const withoutEncodingSuffix = relativePath.toLowerCase().replace(/\.d$/, "");
  const extension = withoutEncodingSuffix.slice(withoutEncodingSuffix.lastIndexOf("."));
  return ({ ".js": "application/javascript", ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".svg": "image/svg+xml" } as Record<string, string>)[extension] ?? "application/octet-stream";
}
