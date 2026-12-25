import { randomUUID } from "node:crypto";
import { open, readFile, realpath, stat } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import type { LocalServerConnection, LocalServerLanAddress, LocalServerLogEntry, LocalServerStatus, LogEntry, MockRule } from "../../shared/contracts";
import { getMockRuleResponseBody, mockRuleMatches } from "../../shared/mock-rules";
import { HttpProxy, type TcpBridgeLike } from "../http/http-proxy";
import { TcpBridgePool } from "../tcp/tcp-bridge";
import { createTztCodec, type TztCodec } from "../tcp/tzt-codec";
import type { LocalService } from "./local-service";
import { parseLocalServiceRouteAddress } from "./route-address";
import { decodeTztBody, encodeB707ResponseFields, encodeTztBodyWithMetadata, findTztValue, normalizeReqNo, type TztBodyFields } from "./tzt-payload";

export const DEFAULT_LOCAL_SERVER_PORT = 7778;
export const DEFAULT_LOCAL_SERVER_TIMEOUT_MS = 1_800_000;
export const DEFAULT_LOCAL_SERVER_DOCUMENT = "LoadBalance.dll";
export const DEFAULT_LOCAL_SERVER_HTTP_DIRECTORIES = ["/DownLoad/"];
const MAX_LOCAL_SERVER_LOGS = 300;
const MAX_LOCAL_SERVER_LOG_BYTES = 2 * 1024 * 1024;
const MAX_LOCAL_SERVER_CONNECTIONS = 100;
const TZT_HEADER_SIZE = 6;
const TZT_MIN_PAYLOAD_SIZE = 11;
const TZT_MAX_FRAME_SIZE = 64 * 1024 * 1024;
const TZT_CONTROL_ACTION = "46";
const TZT_RESOURCE_DOWNLOAD_ACTION = "255";
const TZT_FILE_SYNC_ACTION = "3010";
const TZT_NATIVE_LOG_FILTER_ACTIONS = new Set(["42004", "20250", "20251", "254"]);
const TZT_RESOURCE_DOWNLOAD_ERROR = "-202007";
const TZT_MAX_LOCAL_RESOURCE_BYTES = 32 * 1024 * 1024;

type ClosableTcpBridge = TcpBridgeLike & { close?: () => Promise<void> };

/** 统计一条本地服务器日志占用的近似字节数，供日志窗口裁剪使用。 */
function localServerLogEntryBytes(entry: LocalServerLogEntry): number {
  return Buffer.byteLength(entry.message, "utf8")
    + Buffer.byteLength(entry.json ?? "", "utf8")
    + Buffer.byteLength(entry.requestParams ?? "", "utf8")
    + Buffer.byteLength(entry.responseData ?? "", "utf8");
}

type LocalProtocol = "http" | "tcp";
type TztMagic = "B707" | "DD07" | "E007";

interface MutableLocalServerConnection extends LocalServerConnection {
  sockets: Set<LocalServerClientSocket>;
}

interface LocalServerClientSocket {
  socket: net.Socket;
  protocol: "pending" | LocalProtocol;
}

interface TztFrame {
  bytes: Buffer;
  magic: TztMagic;
  payloadBytes: number;
}

interface IncompleteTztFrame {
  bytes: Buffer;
  magic: TztMagic;
  expectedBytes?: number;
}

/** 同一条请求的待应答信息；应答日志用它补齐请求入参和耗时。 */
interface PendingTztRequest {
  logId: string;
  request: Record<string, string>;
  action?: string;
  reqNo?: string;
  handleSerialNo?: string;
}

interface TztMatchKeys {
  action?: string;
  reqNo?: string;
  handleSerialNo?: string;
}

/** 移动端 TZT 帧头中可直接读取的业务字段；Body 不进入日志。 */
interface ParsedTztHeader {
  action?: string;
  type?: number;
  dataLength?: number;
  data?: string;
  reqNo?: string;
  bodyOffset?: number;
}

/** B707 帧头固定为 Action(u16) + Type(u8) + reserved(u16) + DataLength(u32)。 */
interface ParsedB707Header {
  action?: string;
  type?: number;
  dataLength?: number;
  data?: Buffer;
  bodyOffset?: number;
}

/** 从 .d 文件拆出的实际资源内容及 Win 版应答使用的 Volume。 */
interface LocalResourcePayload {
  payload: Buffer;
  volume: number;
}

const HTTP_METHODS = new Set(["GET", "POST", "HEAD", "PUT", "DELETE", "OPTIONS", "PATCH", "CONNECT", "TRACE"]);

/**
 * 根据首包判断连接类型。
 * 手机访问本地服务时既可能发送 HTTP 静态文件请求，也可能发送 TZT 二进制帧；
 * 在首包不足或仍可能是 HTTP 方法前缀时返回 undefined，等待更多数据。
 */
function classifyLocalProtocol(buffer: Buffer): LocalProtocol | undefined {
  if (buffer.length === 0) return undefined;
  const text = buffer.subarray(0, Math.min(buffer.length, 32)).toString("latin1");
  if (text.startsWith("PRI * HTTP/2.0")) return "http";
  const method = /^([A-Z]{3,8}) /.exec(text)?.[1];
  if (method !== undefined && HTTP_METHODS.has(method)) return "http";
  if (buffer.length < 8 && [...HTTP_METHODS].some((candidate) => candidate.startsWith(text))) return undefined;
  return "tcp";
}

export interface LocalServerOptions {
  localService: LocalService;
  bindHost?: string;
  port?: number;
  timeoutMs?: number;
  /** 与当前代理实例共享的 Mock 规则；HTTP 请求在本地服务器内直接应答。 */
  mockRules?: readonly MockRule[];
  tcpBridge?: TcpBridgeLike;
  tztCodec?: TztCodec;
  onLog?: (entry: LogEntry) => void;
  onLoginValuesChanged?: (values: Record<string, string>) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 复制 Mock 规则快照，避免调用方后续修改配置对象时影响已启动的本地服务器。
 *
 * @param rules 当前实例的 Mock 规则；未配置时为 undefined 或空数组。
 * @returns 独立规则数组，headers 也完成一层复制。
 */
function cloneMockRules(rules: readonly MockRule[] | undefined): MockRule[] {
  return (rules ?? []).map((rule) => ({
    ...rule,
    headers: { ...rule.headers },
    ...(rule.responseAlternatives === undefined ? {} : { responseAlternatives: rule.responseAlternatives.map((alternative) => ({ ...alternative })) }),
  }));
}

function normalizeRemoteAddress(address: string | undefined): string {
  if (address === undefined || address === "") return "unknown";
  return address.startsWith("::ffff:") ? address.slice(7) : address;
}

function parseJsonText(value: string | undefined): unknown {
  if (value === undefined || value.trim() === "") return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/**
 * 将 Win 版 Action=255 的 filename 安全映射到资源根。
 * 兼容 /vue/...、download/...、download\\... 以及资源根下的相对路径。
 */
async function resolveLocalResourceFile(projectPath: string, filename: string): Promise<string | undefined> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(filename);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) return undefined;
  let relative = decoded.replace(/\\/g, "/").replace(/^\/+/, "");
  if (/^download\//i.test(relative)) relative = relative.slice("download/".length);
  if (relative === "" || relative.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;

  for (const rootName of ["DownLoad", "download"]) {
    let root: string;
    try {
      root = await realpath(path.join(projectPath, rootName));
    } catch {
      continue;
    }
    try {
      const candidate = await realpath(path.join(root, relative));
      if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) continue;
      return candidate;
    } catch {
      // Try the next resource-root spelling.
    }
  }
  return undefined;
}

/**
 * .d 文件本身已经是完整下载资源（末尾可能带 CRC32）。
 * Win 版会原样返回整个文件，并把整个文件的 CRC32 作为 Volume。
 */
function packLocalResource(fileBytes: Buffer): LocalResourcePayload {
  const volume = crc32(fileBytes) >>> 0;
  return { payload: fileBytes, volume };
}

/** 读取 .d 文件末尾 4 字节的版本号；Win 版 Action=3010 用它判断资源是否变化。 */
async function readLocalResourceVersion(filePath: string): Promise<number | undefined> {
  try {
    const details = await stat(filePath);
    if (!details.isFile() || details.size < 4) return undefined;
    const handle = await open(filePath, "r");
    try {
      const trailer = Buffer.alloc(4);
      const { bytesRead } = await handle.read(trailer, 0, trailer.length, Number(details.size) - trailer.length);
      if (bytesRead !== trailer.length) return undefined;
      return trailer.readUInt32LE(0);
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

/** 解析 GRID 行尾的 CRC 版本号；非法值按“需要更新”处理，与 Win 版一致。 */
function parseLocalResourceGridVersion(value: string): number | undefined {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const version = Number(trimmed);
  return Number.isSafeInteger(version) && version >= 0 && version <= 0xffffffff ? version : undefined;
}

/** 手机同时存在 `路径=版本` 和 Win 本地服务常见的 `路径|版本|` 两种 GRID 行格式。 */
function parseLocalResourceGridLine(line: string): { requestedPath: string; version: string } | undefined {
  const pipeSeparator = line.indexOf("|");
  if (pipeSeparator > 0) {
    const versionEnd = line.indexOf("|", pipeSeparator + 1);
    return {
      requestedPath: line.slice(0, pipeSeparator),
      version: versionEnd === -1 ? line.slice(pipeSeparator + 1) : line.slice(pipeSeparator + 1, versionEnd),
    };
  }
  const equalsSeparator = line.lastIndexOf("=");
  if (equalsSeparator <= 0) return undefined;
  return {
    requestedPath: line.slice(0, equalsSeparator),
    version: line.slice(equalsSeparator + 1),
  };
}

/**
 * Win 版 Action=3010：手机上报自己已有的文件清单（路径=文件尾 CRC），
 * 本地只返回缺失或尾 CRC 不一致的文件，格式为每行 `路径|`。
 */
async function collectChangedLocalResources(projectPath: string, grid: string | undefined): Promise<string[]> {
  const changed: string[] = [];
  if (grid === undefined || grid === "") return changed;
  for (const line of grid.split(/\r\n|\r|\n/)) {
    if (line.length === 0) continue;
    const entry = parseLocalResourceGridLine(line);
    if (entry === undefined) continue;
    const expectedVersion = parseLocalResourceGridVersion(entry.version);
    let changedFile = true;
    if (expectedVersion !== undefined) {
      const resolved = await resolveLocalResourceFile(projectPath, entry.requestedPath);
      if (resolved !== undefined) {
        const version = await readLocalResourceVersion(resolved);
        if (version !== undefined) changedFile = version !== expectedVersion;
      }
    }
    if (changedFile) changed.push(`${entry.requestedPath}|`);
  }
  return changed;
}

/** 找到所选加密目录下的资源根，兼容 Win 版的 DownLoad 与 download 拼写。 */
async function findLocalResourceRoot(projectPath: string): Promise<string | undefined> {
  for (const rootName of ["DownLoad", "download"]) {
    const candidate = path.join(projectPath, rootName);
    const details = await stat(candidate).catch(() => undefined);
    if (details?.isDirectory() === true) return candidate;
  }
  return undefined;
}

/** 依次尝试请求中的文件名/URL 路径，返回完整的 .d 资源。 */
async function loadLocalResource(projectPath: string, candidates: string[]): Promise<LocalResourcePayload | undefined> {
  for (const candidate of candidates) {
    if (candidate === "") continue;
    const resolved = await resolveLocalResourceFile(projectPath, candidate);
    if (resolved === undefined) continue;
    try {
      const details = await stat(resolved);
      if (!details.isFile() || details.size > TZT_MAX_LOCAL_RESOURCE_BYTES) continue;
      return packLocalResource(await readFile(resolved));
    } catch {
      // Continue with the next filename candidate.
    }
  }
  return undefined;
}

/**
 * 按手机端 DD07/E007 帧格式生成 Action=255 的本地资源应答。
 * 成功应答使用 Win 的 6 字节扩展头：前 2 字节为 0，后 4 字节为压缩前 K/V 长度。
 */
function buildMobileTztResponse(
  frame: TztFrame,
  parsed: ParsedTztHeader,
  action: string,
  body: Buffer,
  metadata: Buffer,
  data?: Buffer,
): Buffer | undefined {
  if (frame.magic === "B707" || parsed.dataLength === undefined || parsed.type === undefined) return undefined;
  const metadataOffset = 12 + parsed.dataLength;
  if (metadataOffset + 6 > frame.bytes.length || metadata.length !== 6) return undefined;
  const responseData = data ?? frame.bytes.subarray(12, metadataOffset);
  const payloadBytes = 6 + responseData.length + 6 + body.length;
  if (payloadBytes > 0xffffffff) return undefined;
  const response = Buffer.alloc(TZT_HEADER_SIZE + payloadBytes);
  response.writeUInt16LE(frame.magic === "E007" ? 0x07e0 : 0x07dd, 0);
  response.writeUInt32LE(payloadBytes, 2);
  response.writeUInt16LE(Number(action), 6);
  response.writeUInt16LE(parsed.type, 8);
  response.writeUInt16LE(responseData.length, 10);
  responseData.copy(response, 12);
  metadata.copy(response, 12 + responseData.length);
  body.copy(response, 18 + responseData.length);
  return response;
}

/** 按 Win 版 B707 格式生成 Type=1 应答：Action + Data 原样回写 + 加密 K/V。 */
function buildB707Response(frame: TztFrame, parsed: ParsedB707Header, action: string, body: Buffer): Buffer | undefined {
  if (frame.magic !== "B707" || parsed.data === undefined || parsed.dataLength === undefined) return undefined;
  const payloadBytes = 2 + 1 + 2 + 4 + parsed.data.length + 1 + body.length;
  if (payloadBytes > 0xffffffff) return undefined;
  const response = Buffer.alloc(TZT_HEADER_SIZE + payloadBytes);
  response.writeUInt16LE(0x07b7, 0);
  response.writeUInt32LE(payloadBytes, 2);
  response.writeUInt16LE(Number(action), 6);
  response.writeUInt8(1, 8);
  response.writeUInt16LE(0, 9);
  response.writeUInt32LE(parsed.data.length, 11);
  parsed.data.copy(response, 15);
  response[15 + parsed.data.length] = 0;
  body.copy(response, 16 + parsed.data.length);
  return response;
}

function actionFromParams(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return /(?:^|[&\s])Action=(\d+)/i.exec(value)?.[1];
}

/** 控制帧和本地资源下载不属于页面业务请求，不写入请求日志。 */
function isNonBusinessTztAction(action: string | undefined): boolean {
  return action === TZT_CONTROL_ACTION || action === TZT_RESOURCE_DOWNLOAD_ACTION;
}

/** 原生客户端固定链路请求只转发，不写入本地服务器请求日志。 */
function shouldSkipLocalServerLog(action: string | undefined): boolean {
  return isNonBusinessTztAction(action)
    || (action !== undefined && TZT_NATIVE_LOG_FILTER_ACTIONS.has(action));
}

function tztMagic(bytes: Buffer): TztMagic | undefined {
  if (bytes.length < 2 || bytes[1] !== 0x07) return undefined;
  if (bytes[0] === 0xb7) return "B707";
  if (bytes[0] === 0xdd) return "DD07";
  if (bytes[0] === 0xe0) return "E007";
  return undefined;
}

function findTztMagicOffset(bytes: Buffer): number {
  for (let index = 0; index < bytes.length - 1; index += 1) {
    if (bytes[index + 1] !== 0x07) continue;
    if (bytes[index] === 0xb7 || bytes[index] === 0xdd || bytes[index] === 0xe0) return index;
  }
  return -1;
}

function readTextValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function readNormalizedField(source: Record<string, unknown> | undefined, names: string[]): string | undefined {
  if (source === undefined) return undefined;
  const normalizedNames = new Set(names.map((name) => name.toLowerCase()));
  for (const [key, value] of Object.entries(source)) {
    if (!normalizedNames.has(key.toLowerCase())) continue;
    const text = readTextValue(value);
    if (text !== undefined) return text;
  }
  return undefined;
}

/** 把 B707 解码结果转换为统一的字符串参数表，保持日志 JSON 可读。 */
function normalizeTztParams(source: Record<string, unknown> | undefined): Record<string, string> {
  if (source === undefined) return {};
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string") values[key] = value;
    else if (typeof value === "number" || typeof value === "boolean") values[key] = String(value);
  }
  return values;
}

/**
 * 统一提取请求与应答的配对键。
 * Reqno 可能是完整 ReqTag，因此先归一化为短序号；HandleSerialNo 保持独立，避免和业务 Reqno 混用。
 */
function readTztMatchKeys(
  parsed: ParsedTztHeader | undefined,
  bodyFields: TztBodyFields | undefined,
  decoded: Record<string, unknown> | undefined,
): TztMatchKeys {
  const values = bodyFields?.values ?? {};
  const rawReqNo = findTztValue(values, ["Reqno", "ReqNo"])
    ?? readNormalizedField(decoded, ["Reqno", "ReqNo"])
    ?? findTztValue(values, ["ReqTag"])
    ?? readNormalizedField(decoded, ["ReqTag"]);
  const reqNo = normalizeReqNo(rawReqNo) ?? bodyFields?.reqNo ?? parsed?.reqNo;
  const handleSerialNo = findTztValue(values, ["HandleSerialNo"])
    ?? readNormalizedField(decoded, ["HandleSerialNo"]);
  const action = parsed?.action ?? bodyFields?.action ?? readNormalizedField(decoded, ["Action"]);
  return {
    ...(action === undefined ? {} : { action }),
    ...(reqNo === undefined ? {} : { reqNo }),
    ...(handleSerialNo === undefined ? {} : { handleSerialNo }),
  };
}

/** 把 Mock JSON 中的标量、对象和数组统一转换成 TZT K/V 可承载的字符串。 */
function mockFieldText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return undefined;
}

/**
 * 将 Mock 应答转换为 TZT Body 字段。
 * 手机业务帧没有 HTTP 状态码，因此 JSON 对象中的字段就是实际应答；
 * 同时统一 Action、Reqno、ErrorNo 等协议字段的大小写，避免客户端按固定键名读取失败。
 */
function mockRuleResponseValues(rule: MockRule, action: string, reqNo: string | undefined): Record<string, string> | undefined {
  const responseBody = getMockRuleResponseBody(rule).trim();
  const parsedValues: Record<string, string> = {};
  if (responseBody !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(responseBody);
    } catch {
      parsed = undefined;
    }
    if (parsed !== undefined) {
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
      for (const [key, value] of Object.entries(parsed)) {
        const text = mockFieldText(value);
        if (text !== undefined) parsedValues[key] = text;
      }
    } else {
      if (!responseBody.includes("=")) return undefined;
      for (const [key, value] of new URLSearchParams(responseBody)) parsedValues[key] = value;
      if (Object.keys(parsedValues).length === 0) return undefined;
    }
  }

  const protocolNames: Record<string, string> = {
    action: "Action",
    reqno: "Reqno",
    errorno: "ErrorNo",
    errormessage: "ErrorMessage",
    serviceid: "ServiceId",
  };
  const protocolValues: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsedValues)) {
    const protocolName = protocolNames[key.toLowerCase()];
    if (protocolName === undefined) continue;
    delete parsedValues[key];
    protocolValues[protocolName] ??= value;
  }

  return {
    ...parsedValues,
    Action: action,
    ...(reqNo === undefined ? {} : { Reqno: reqNo }),
    ...(protocolValues.ErrorNo === undefined ? {} : { ErrorNo: protocolValues.ErrorNo }),
    ...(protocolValues.ErrorMessage === undefined ? {} : { ErrorMessage: protocolValues.ErrorMessage }),
    ...(protocolValues.ServiceId === undefined ? {} : { ServiceId: protocolValues.ServiceId }),
  };
}

function decodeTztText(bytes: Buffer): string | undefined {
  if (bytes.length === 0) return "";
  if (bytes.some((byte) => byte < 0x09 || (byte > 0x0d && byte < 0x20))) return undefined;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder("gbk").decode(bytes);
  }
  if (text.includes("\uFFFD") || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text)) return undefined;
  return text;
}

/**
 * 真实手机使用 DD07/E007 固定帧头：Action、Type、DataLength 均为小端。
 * 只读取明确位于帧头和数据段中的可读字段，绝不扫描或输出加密 Body。
 */
function parseMobileTztHeader(bytes: Buffer, magic: TztMagic): ParsedTztHeader | undefined {
  if (magic === "B707" || bytes.length < 12) return undefined;
  const action = bytes.readUInt16LE(6).toString();
  const type = bytes.readUInt16LE(8);
  const dataLength = bytes.readUInt16LE(10);
  if (12 + dataLength > bytes.length) return { action, type, dataLength };
  const data = decodeTztText(bytes.subarray(12, 12 + dataLength));
  const reqNo = data?.split("=")[1];
  const metadataEnd = 12 + dataLength + 6;
  return {
    action,
    type,
    dataLength,
    ...(data === undefined ? {} : { data }),
    ...(reqNo === undefined || !/^\d+$/.test(reqNo) ? {} : { reqNo }),
    ...(metadataEnd > bytes.length ? {} : { bodyOffset: metadataEnd }),
  };
}

/** 解析 B707 帧头；Data 原样保留，供应答回写。 */
function parseB707Header(bytes: Buffer): ParsedB707Header | undefined {
  if (bytes.length < 15) return undefined;
  const action = bytes.readUInt16LE(6).toString();
  const type = bytes[8];
  const dataLength = bytes.readUInt32LE(11);
  if (dataLength > bytes.length - 15) return { action, type, dataLength };
  const data = Buffer.from(bytes.subarray(15, 15 + dataLength));
  let bodyOffset = 15 + dataLength;
  if (bytes[bodyOffset] === 0) bodyOffset += 1;
  return { action, type, dataLength, data, ...(bodyOffset <= bytes.length ? { bodyOffset } : {}) };
}

/** 按 TZT 帧头长度切分 TCP 流，只在完整帧到达后交给日志记录。 */
class TztFrameSplitter {
  private buffer: Buffer = Buffer.alloc(0);

  public constructor(
    private readonly onFrame: (frame: TztFrame) => void,
    private readonly onIncomplete: (frame: IncompleteTztFrame) => void,
  ) {}

  public push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.length < 2) return;
      const magic = tztMagic(this.buffer);
      if (magic === undefined) {
        const offset = findTztMagicOffset(this.buffer);
        if (offset < 0) {
          this.buffer = this.buffer.subarray(this.buffer.length - 1);
          return;
        }
        this.buffer = this.buffer.subarray(offset);
        continue;
      }
      if (this.buffer.length < TZT_HEADER_SIZE) return;
      const payloadBytes = this.buffer.readUInt32LE(2);
      if (payloadBytes < TZT_MIN_PAYLOAD_SIZE || payloadBytes > TZT_MAX_FRAME_SIZE) {
        this.buffer = this.buffer.subarray(2);
        continue;
      }
      const frameBytes = TZT_HEADER_SIZE + payloadBytes;
      if (this.buffer.length < frameBytes) return;
      const bytes = Buffer.from(this.buffer.subarray(0, frameBytes));
      this.buffer = this.buffer.subarray(frameBytes);
      this.onFrame({ bytes, magic, payloadBytes });
    }
  }

  public flush(): void {
    const bytes = this.buffer;
    this.buffer = Buffer.alloc(0);
    if (bytes.length < 2) return;
    const magic = tztMagic(bytes);
    if (magic === undefined) return;
    const expectedBytes = bytes.length < TZT_HEADER_SIZE ? undefined : TZT_HEADER_SIZE + bytes.readUInt32LE(2);
    this.onIncomplete({ bytes, magic, ...(expectedBytes === undefined ? {} : { expectedBytes }) });
  }
}

function isIPv4Family(family: string | number): boolean {
  return family === "IPv4" || family === 4;
}

function lanPriority(address: string): number {
  if (address.startsWith("192.168.")) return 0;
  if (address.startsWith("10.")) return 1;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 2;
  return 3;
}

/**
 * 按网卡名判断地址用途。macOS 常见的 en0 是 WiFi，其他非虚拟网卡归为本地网卡；
 * Windows/Linux 则识别 Wi-Fi、WLAN、Wireless 等常见命名。
 */
export function classifyLocalServerLanScope(interfaceName: string, platform: NodeJS.Platform = process.platform): LocalServerLanAddress["scope"] {
  const normalized = interfaceName.trim().toLowerCase();
  if (/wi-?fi|wlan|wireless|airport/.test(normalized)) return "wifi";
  if (platform === "darwin" && normalized === "en0") return "wifi";
  return "local";
}

/** 返回可供手机访问的局域网 IPv4 地址及网卡来源；WiFi 地址排在本地地址之前。 */
export function getLocalServerLanInterfaces(bindHost: string): LocalServerLanAddress[] {
  if (bindHost !== "0.0.0.0" && bindHost !== "::" && bindHost !== "[::]") return [];
  const addresses = new Map<string, LocalServerLanAddress>();
  for (const [interfaceName, entries] of Object.entries(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (!isIPv4Family(entry.family) || entry.internal) continue;
      if (entry.address.startsWith("127.") || entry.address.startsWith("169.254.")) continue;
      if (!addresses.has(entry.address)) {
        addresses.set(entry.address, {
          address: entry.address,
          interfaceName,
          scope: classifyLocalServerLanScope(interfaceName),
        });
      }
    }
  }
  const scopePriority = (scope: LocalServerLanAddress["scope"]): number => scope === "wifi" ? 0 : 1;
  return [...addresses.values()].sort((left, right) =>
    scopePriority(left.scope) - scopePriority(right.scope)
    || lanPriority(left.address) - lanPriority(right.address)
    || left.interfaceName.localeCompare(right.interfaceName)
    || left.address.localeCompare(right.address));
}

/** 兼容只需要地址字符串的调用方。 */
export function getLocalServerLanAddresses(bindHost: string): string[] {
  return getLocalServerLanInterfaces(bindHost).map((entry) => entry.address);
}

/**
 * 本地服务 HTTP 服务器：监听 0.0.0.0:7778，复用 HttpProxy 的静态文件和 Action 路由能力。
 * 与代理实例的 8080 监听生命周期独立，停止代理不会中断手机访问。
 */
export class LocalServer {
  private readonly localService: LocalService;
  private readonly bindHost: string;
  private readonly configuredPort: number;
  private readonly timeoutMs: number;
  private mockRules: MockRule[];
  private readonly injectedBridge: TcpBridgeLike | undefined;
  private readonly injectedCodec: TztCodec | undefined;
  private readonly onLog: ((entry: LogEntry) => void) | undefined;
  private readonly onLoginValuesChanged: ((values: Record<string, string>) => void) | undefined;
  private proxy: HttpProxy | undefined;
  private bridge: ClosableTcpBridge | undefined;
  private codec: TztCodec | undefined;
  private server: net.Server | undefined;
  private readonly sockets = new Set<net.Socket>();
  private readonly connections = new Map<string, MutableLocalServerConnection>();
  private readonly logEntries: LocalServerLogEntry[] = [];
  /** 请求队列：按实际 TCP socket 隔离，支持 Reqno、B707 序号精确配对和 Action FIFO 兜底。 */
  private readonly pendingTztRequests = new Map<net.Socket, PendingTztRequest[]>();
  /** 每个客户端 socket 的转发队列，保证请求日志先入队、同一连接的帧按顺序发给上游。 */
  private readonly tztRequestQueues = new WeakMap<net.Socket, Promise<void>>();
  /** 每个客户端 socket 的应答日志队列，保证重复序号或 Action 兜底按应答顺序消费请求。 */
  private readonly tztResponseQueues = new WeakMap<net.Socket, Promise<void>>();
  private logBytes = 0;
  private ownsBridge = false;
  private ownsCodec = false;
  private state: LocalServerStatus["state"] = "stopped";
  private actualPort: number | undefined;
  private projectPath: string | undefined;
  private error: string | undefined;
  private warning: string | undefined;
  private lifecycleQueue: Promise<unknown> = Promise.resolve();

  public constructor(options: LocalServerOptions) {
    this.localService = options.localService;
    this.bindHost = options.bindHost ?? "0.0.0.0";
    this.configuredPort = options.port ?? DEFAULT_LOCAL_SERVER_PORT;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_LOCAL_SERVER_TIMEOUT_MS;
    this.mockRules = cloneMockRules(options.mockRules);
    this.injectedBridge = options.tcpBridge;
    this.injectedCodec = options.tztCodec;
    this.onLog = options.onLog;
    this.onLoginValuesChanged = options.onLoginValuesChanged;
  }

  public start(): Promise<LocalServerStatus> {
    return this.enqueue(() => this.startInternal());
  }

  public stop(): Promise<LocalServerStatus> {
    return this.enqueue(() => this.stopInternal());
  }

  public status(): LocalServerStatus {
    const projectPath = this.projectPath ?? this.localService.projectDirectory();
    return {
      state: this.state,
      bindHost: this.bindHost,
      port: this.actualPort ?? this.configuredPort,
      ...(projectPath === undefined ? {} : { projectPath }),
      lanAddresses: this.state === "running" ? getLocalServerLanAddresses(this.bindHost) : [],
      lanInterfaces: this.state === "running" ? getLocalServerLanInterfaces(this.bindHost) : [],
      connections: [...this.connections.values()]
        .map((connection) => this.connectionSnapshot(connection))
        .sort((left, right) => right.connectedAt.localeCompare(left.connectedAt)),
      logs: this.logEntries.map((entry) => ({ ...entry })),
      ...(this.error === undefined ? {} : { error: this.error }),
      ...(this.warning === undefined ? {} : { warning: this.warning }),
    };
  }

  /**
   * 热更新当前实例的 HTTP Mock 规则。
   *
   * @param rules 最新规则快照；会复制规则和 headers，避免外部修改影响运行中的服务器。
   * 本地服务器未启动时只保存规则，下一次启动注入内部 HttpProxy；已启动时立即生效。
   */
  public setMockRules(rules: readonly MockRule[]): void {
    this.mockRules = cloneMockRules(rules);
    this.proxy?.setMockRules(this.mockRules);
  }

  public clearLogs(): LocalServerStatus {
    this.logEntries.length = 0;
    this.logBytes = 0;
    this.pendingTztRequests.clear();
    return this.status();
  }

  public disconnectConnection(id: string): LocalServerStatus {
    const connection = [...this.connections.values()].find((candidate) => candidate.id === id);
    if (connection !== undefined && connection.state !== "closed") {
      const sockets = [...connection.sockets].map((entry) => entry.socket);
      this.markConnectionClosed(connection, "info", "客户端连接已手动断开");
      for (const socket of sockets) socket.destroy();
    }
    return this.status();
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycleQueue.then(operation, operation);
    this.lifecycleQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async startInternal(): Promise<LocalServerStatus> {
    if (this.state === "running") return this.status();
    this.state = "starting";
    this.error = undefined;
    this.warning = undefined;

    try {
      const localStatus = await this.localService.reload();
      const config = this.localService.getConfig();
      if (!config.enabled) return await this.fail("请先启用本地服务");

      const route = parseLocalServiceRouteAddress(config.routeAddress);
      if (route.route === undefined) return await this.fail(route.error ?? "路由地址未配置");
      const routeTarget = route.route;

      const projectPath = this.localService.projectDirectory();
      if (projectPath === undefined) return await this.fail("加密目录未配置");
      const projectDetails = await stat(projectPath).catch(() => undefined);
      if (projectDetails === undefined || !projectDetails.isDirectory()) {
        return await this.fail(`加密目录不存在或不是目录：${projectPath}`);
      }
      const warnings: string[] = [];
      if (await findLocalResourceRoot(projectPath) === undefined) warnings.push("未找到 DownLoad 资源目录，页面资源下载会返回 -202007");
      if (!localStatus.h5jy.configured) warnings.push(localStatus.h5jy.error ?? "H5JY 未就绪");
      if (!localStatus.pswCode.configured) warnings.push(localStatus.pswCode.error ?? "PSWCode 未就绪");

      const bridge = this.injectedBridge ?? new TcpBridgePool({
        connectTimeoutMs: this.timeoutMs,
        requestTimeoutMs: this.timeoutMs,
      });
      if (this.codec === undefined) {
        this.codec = this.injectedCodec ?? createTztCodec();
        this.ownsCodec = this.injectedCodec === undefined;
      }
      this.bridge = bridge;
      this.ownsBridge = this.injectedBridge === undefined;
      this.projectPath = projectPath;
      this.warning = warnings.length === 0 ? undefined : warnings.join("；");

      const proxy = new HttpProxy({
        bindHost: "127.0.0.1",
        port: 0,
        timeoutMs: this.timeoutMs,
        projectPath,
        defaultDocument: DEFAULT_LOCAL_SERVER_DOCUMENT,
        httpDirectories: [...DEFAULT_LOCAL_SERVER_HTTP_DIRECTORIES],
        allowAnyClient: true,
        restrictProjectPaths: true,
        headStaticResponses: true,
        rules: [],
        mockRules: this.mockRules,
        tcpTargets: [{
          id: "local-service",
          name: "local-service",
          host: route.route.host,
          port: route.route.port,
          transport: route.route.transport,
          enabled: true,
        }],
        tcpBridge: bridge,
        localService: this.localService,
        logAllRequests: true,
        onLog: (entry) => this.handleHttpLog(entry),
        onLoginValuesChanged: this.onLoginValuesChanged,
      });
      this.proxy = proxy;
      const httpAddress = await proxy.start();
      const server = net.createServer((socket) => this.handleConnection(socket, routeTarget, httpAddress.port));
      this.server = server;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host: this.bindHost, port: this.configuredPort }, () => resolve());
      }).catch((error) => {
        this.server = undefined;
        server.close();
        throw error;
      });
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("TCP server did not provide an address");
      this.actualPort = address.port;
      this.state = "running";
      this.appendLog({
        level: "info",
        kind: "system",
        message: `本地服务器已启动 ${this.bindHost}:${this.actualPort}`,
        json: JSON.stringify({ type: "server-started", bindHost: this.bindHost, port: this.actualPort, projectPath, route: `${routeTarget.host}:${routeTarget.port}`, warning: this.warning }, null, 2),
      });
      if (this.warning !== undefined) {
        this.appendLog({
          level: "warn",
          kind: "system",
          message: this.warning,
          json: JSON.stringify({ type: "server-warning", warning: this.warning }, null, 2),
        });
      }
      return this.status();
    } catch (error) {
      return await this.fail(error);
    }
  }

  private async stopInternal(): Promise<LocalServerStatus> {
    if (this.state === "stopped") return this.status();
    this.state = "stopping";
    const proxy = this.proxy;
    const bridge = this.bridge;
    const server = this.server;
    const ownsBridge = this.ownsBridge;
    const codec = this.codec;
    const ownsCodec = this.ownsCodec;
    this.proxy = undefined;
    this.bridge = undefined;
    this.codec = undefined;
    this.server = undefined;
    this.ownsBridge = false;
    this.ownsCodec = false;
    this.actualPort = undefined;
    this.projectPath = undefined;
    this.pendingTztRequests.clear();
    for (const connection of this.connections.values()) {
      this.markConnectionClosed(connection, "info", `${connection.protocol === "pending" ? "客户端" : connection.protocol.toUpperCase()} 连接已断开`);
    }
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();

    let stopError: unknown;
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve())).catch((error: unknown) => { stopError = error; });
    }
    await proxy?.stop().catch((error: unknown) => { stopError = error; });
    if (ownsBridge) await bridge?.close?.().catch((error: unknown) => { stopError ??= error; });
    if (ownsCodec && codec !== undefined) await Promise.resolve(codec.close?.()).catch((error: unknown) => { stopError ??= error; });
    if (stopError === undefined) {
      this.state = "stopped";
      this.error = undefined;
      this.warning = undefined;
      this.appendLog({
        level: "info",
        kind: "system",
        message: "本地服务器已停止",
        json: JSON.stringify({ type: "server-stopped" }, null, 2),
      });
    } else {
      this.state = "error";
      this.error = errorMessage(stopError);
      this.appendLog({
        level: "error",
        kind: "system",
        message: `本地服务器停止失败：${this.error}`,
        json: JSON.stringify({ type: "server-stop-error", error: this.error }, null, 2),
      });
    }
    return this.status();
  }

  private async fail(error: unknown): Promise<LocalServerStatus> {
    const proxy = this.proxy;
    const bridge = this.bridge;
    const server = this.server;
    const ownsBridge = this.ownsBridge;
    const codec = this.codec;
    const ownsCodec = this.ownsCodec;
    this.proxy = undefined;
    this.bridge = undefined;
    this.codec = undefined;
    this.server = undefined;
    this.ownsBridge = false;
    this.ownsCodec = false;
    this.actualPort = undefined;
    this.pendingTztRequests.clear();
    this.state = "error";
    this.error = errorMessage(error);
    for (const connection of this.connections.values()) {
      this.markConnectionClosed(connection, "info", `${connection.protocol === "pending" ? "客户端" : connection.protocol.toUpperCase()} 连接已断开`);
    }
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server !== undefined) await new Promise<void>((resolve) => server.close(() => resolve())).catch(() => undefined);
    await proxy?.stop().catch(() => undefined);
    if (ownsBridge) await bridge?.close?.().catch(() => undefined);
    if (ownsCodec && codec !== undefined) await Promise.resolve(codec.close?.()).catch(() => undefined);
    this.appendLog({
      level: "error",
      kind: "system",
      message: `本地服务器启动失败：${this.error}`,
      json: JSON.stringify({ type: "server-start-error", error: this.error }, null, 2),
    });
    return this.status();
  }

  /** 等待客户端首包，再按 HTTP 或 TZT 二进制协议分流。 */
  private handleConnection(socket: net.Socket, route: { host: string; port: number }, httpPort: number): void {
    this.sockets.add(socket);
    socket.setNoDelay(true);
    const remoteAddress = normalizeRemoteAddress(socket.remoteAddress);
    const existing = this.connections.get(remoteAddress);
    const connection: MutableLocalServerConnection = existing ?? {
      id: randomUUID(),
      remoteAddress,
      remotePort: socket.remotePort ?? 0,
      protocol: "pending",
      connectedAt: new Date().toISOString(),
      durationMs: 0,
      bytesIn: 0,
      bytesOut: 0,
      state: "connecting",
      sockets: new Set(),
    };
    if (existing !== undefined && existing.sockets.size === 0) {
      connection.remotePort = socket.remotePort ?? 0;
      connection.protocol = "pending";
      connection.connectedAt = new Date().toISOString();
      connection.durationMs = 0;
      connection.bytesIn = 0;
      connection.bytesOut = 0;
      connection.route = undefined;
      connection.state = "connecting";
    }
    const clientSocket: LocalServerClientSocket = { socket, protocol: "pending" };
    connection.sockets.add(clientSocket);
    connection.remotePort = socket.remotePort ?? connection.remotePort;
    this.connections.set(remoteAddress, connection);
    this.refreshConnectionState(connection);
    this.appendConnectionLog(connection, "debug", "客户端已接入本地服务器");
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      const protocol = classifyLocalProtocol(buffer);
      if (protocol === undefined) return;
      clientSocket.protocol = protocol;
      connection.route = `${route.host}:${route.port}`;
      this.refreshConnectionState(connection);
      this.appendConnectionLog(connection, "info", `${protocol.toUpperCase()} 连接已建立`);
      socket.pause();
      socket.off("data", onData);
      if (protocol === "http") {
        this.relay(socket, "127.0.0.1", httpPort, buffer, "http", connection);
      } else {
        this.relay(socket, route.host, route.port, buffer, "tcp", connection);
      }
    };
    socket.on("data", onData);
    socket.once("close", () => {
      socket.off("data", onData);
      this.sockets.delete(socket);
      this.detachClientSocket(connection, clientSocket);
    });
    socket.once("error", (error) => {
      this.appendConnectionLog(connection, "error", `客户端连接异常：${errorMessage(error)}`);
      socket.destroy();
    });
  }

  /**
   * 在 TZT 业务帧上复用 /reqxml 的 Mock 规则。
   *
   * 帧头 Action 是业务标识的权威来源，因此先用它匹配只配置 Action 的规则；
   * 只有规则还要求 ServiceId 时才解密 Body，避免每个普通请求都多解一次密。
   * 命中后按帧类型生成 DD07/E007 或 B707 应答，并直接写回手机，不再访问远端。
   */
  private async tryHandleTztMock(
    connection: MutableLocalServerConnection,
    client: net.Socket,
    frame: TztFrame,
  ): Promise<boolean> {
    if (this.mockRules.length === 0) return false;
    const b707 = frame.magic === "B707" ? parseB707Header(frame.bytes) : undefined;
    const mobile = frame.magic === "B707" ? undefined : parseMobileTztHeader(frame.bytes, frame.magic);
    const action = b707?.action ?? mobile?.action;
    if (action === undefined || action === "" || isNonBusinessTztAction(action)) return false;

    const findRule = (values: Record<string, string>): MockRule | undefined => this.mockRules.find((rule) =>
      mockRuleMatches(rule, "POST", "/reqxml", { ...values, ACTION: action }));
    let values: Record<string, string> = {};
    let rule = findRule(values);
    if (rule === undefined && this.mockRules.some((candidate) => candidate.reqxmlServiceId !== undefined)) {
      if (b707 !== undefined) {
        try {
          values = normalizeTztParams(this.codec === undefined ? undefined : await this.codec.decode(frame.bytes));
        } catch {
          values = {};
        }
      } else if (mobile?.bodyOffset !== undefined) {
        values = decodeTztBody(frame.bytes.subarray(mobile.bodyOffset), "request")?.values ?? {};
      }
      rule = findRule(values);
    }
    if (rule === undefined) return false;

    const decodedReqNo = normalizeReqNo(findTztValue(values, ["Reqno", "ReqNo"]))
      ?? findTztValue(values, ["HandleSerialNo"]);
    const reqNo = decodedReqNo
      ?? mobile?.reqNo
      ?? mobile?.data
      ?? (b707?.data === undefined ? undefined : decodeTztText(b707.data)?.trim());
    const responseValues = mockRuleResponseValues(rule, action, reqNo);
    if (responseValues === undefined) return false;

    let response: Buffer | undefined;
    if (b707 !== undefined) {
      response = buildB707Response(frame, b707, action, encodeB707ResponseFields(responseValues));
    } else if (mobile !== undefined) {
      const encodedBody = encodeTztBodyWithMetadata(responseValues, "response");
      response = buildMobileTztResponse(frame, mobile, action, encodedBody.body, encodedBody.metadata);
    }
    if (response === undefined) return false;

    if (rule.delayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, rule.delayMs));
    if (client.destroyed) return true;
    await this.appendTztRequestLog(connection, client, frame, rule);
    client.write(response);
    await this.queueTztResponseLog(connection, client, { bytes: response, magic: frame.magic, payloadBytes: response.readUInt32LE(2) });
    return true;
  }

  /**
   * 按客户端 socket 串行记录请求并转发到上游。
   * B707 需要异步解密 Body，先完成日志与待匹配队列入队，再发送上游，避免快速应答无法合并。
   */
  private queueTztRequestForward(
    connection: MutableLocalServerConnection,
    client: net.Socket,
    upstream: net.Socket,
    frame: TztFrame,
  ): Promise<void> {
    const previous = this.tztRequestQueues.get(client) ?? Promise.resolve();
    const task = previous
      .then(async () => {
        try {
          await this.appendTztRequestLog(connection, client, frame);
        } finally {
          if (!client.destroyed && !upstream.destroyed) upstream.write(frame.bytes);
        }
      })
      .catch(() => undefined);
    const tracked = task.finally(() => {
      if (this.tztRequestQueues.get(client) === tracked) this.tztRequestQueues.delete(client);
    });
    this.tztRequestQueues.set(client, tracked);
    return tracked;
  }

  /**
   * 按客户端 socket 串行处理上游应答日志。
   * 应答按到达顺序消费待匹配请求，保证重复 Reqno 或 Action 兜底场景仍是一一配对的。
   */
  private queueTztResponseLog(
    connection: MutableLocalServerConnection,
    client: net.Socket,
    frame: TztFrame,
  ): Promise<void> {
    const previous = this.tztResponseQueues.get(client) ?? Promise.resolve();
    const task = previous
      .then(() => this.appendTztResponse(connection, client, frame))
      .catch(() => undefined);
    const tracked = task.finally(() => {
      if (this.tztResponseQueues.get(client) === tracked) this.tztResponseQueues.delete(client);
    });
    this.tztResponseQueues.set(client, tracked);
    return tracked;
  }

  /** 建立到上游的原始 TCP 连接，并双向透传首包及其后的所有字节。 */
  private relay(client: net.Socket, host: string, port: number, initial: Buffer, protocol: LocalProtocol, connection: MutableLocalServerConnection): void {
    const upstream = net.createConnection({ host, port });
    upstream.setNoDelay(true);
    this.sockets.add(upstream);
    let responseSplitter: TztFrameSplitter | undefined;
    if (protocol === "tcp") {
      const splitter = new TztFrameSplitter(
        (frame) => { void this.handleTztClientFrame(connection, client, upstream, frame); },
        (frame) => this.appendIncompleteTztRequestLog(connection, client, frame),
      );
      splitter.push(initial);
      client.on("data", (chunk: Buffer) => splitter.push(chunk));
      client.once("close", () => {
        splitter.flush();
        const requestTasks = this.tztRequestQueues.get(client) ?? Promise.resolve();
        const responseTasks = this.tztResponseQueues.get(client) ?? Promise.resolve();
        void Promise.allSettled([requestTasks, responseTasks]).then(() => {
          this.pendingTztRequests.delete(client);
        });
      });
      client.resume();
      responseSplitter = new TztFrameSplitter(
        (frame) => { void this.queueTztResponseLog(connection, client, frame); },
        () => undefined,
      );
      upstream.on("data", (chunk: Buffer) => responseSplitter?.push(chunk));
      upstream.once("close", () => responseSplitter?.flush());
    }

    let connected = false;
    upstream.once("connect", () => {
      connected = true;
      this.appendConnectionLog(connection, "debug", `上游连接已建立 ${host}:${port}`);
      if (protocol === "http") {
        upstream.write(initial);
        client.pipe(upstream);
      }
      upstream.pipe(client);
    });
    upstream.once("error", (error) => {
      this.appendConnectionLog(connection, "error", `上游连接失败 ${host}:${port}：${errorMessage(error)}`);
      client.destroy();
      upstream.destroy();
    });
    upstream.once("close", () => {
      this.sockets.delete(upstream);
      if (!client.destroyed && !connected) client.destroy();
    });
    client.once("error", () => {
      upstream.destroy();
      client.destroy();
    });
    client.once("close", () => {
      this.sockets.delete(client);
      upstream.destroy();
    });
  }

  /** Action=255/3010 由本地资源目录应答，命中 Mock 的业务帧由本地直接应答，其余继续转发到远端。 */
  private async handleTztClientFrame(
    connection: MutableLocalServerConnection,
    client: net.Socket,
    upstream: net.Socket,
    frame: TztFrame,
  ): Promise<void> {
    if (frame.magic === "B707") {
      const parsed = parseB707Header(frame.bytes);
      if (parsed?.action === TZT_RESOURCE_DOWNLOAD_ACTION) {
        void this.respondToLocalB707Download(client, frame, parsed);
        return;
      }
      if (parsed?.action === TZT_FILE_SYNC_ACTION) {
        void this.handleLocalB707FileSync(connection, client, frame, parsed);
        return;
      }
      if (this.mockRules.length > 0 && await this.tryHandleTztMock(connection, client, frame)) return;
      this.queueTztRequestForward(connection, client, upstream, frame);
      return;
    }

    const parsed = parseMobileTztHeader(frame.bytes, frame.magic);
    if (parsed?.action === TZT_RESOURCE_DOWNLOAD_ACTION) {
      void this.respondToLocalMobileDownload(client, frame, parsed);
      return;
    }
    if (parsed?.action === TZT_FILE_SYNC_ACTION) {
      void this.handleLocalMobileFileSync(connection, client, frame, parsed);
      return;
    }
    if (this.mockRules.length > 0 && await this.tryHandleTztMock(connection, client, frame)) return;
    this.queueTztRequestForward(connection, client, upstream, frame);
  }

  /** 读取本地 .d 文件并按 Win 版 DD07/E007 格式返回 BinData；文件不存在时返回 -202007。 */
  private async respondToLocalMobileDownload(client: net.Socket, frame: TztFrame, parsed: ParsedTztHeader): Promise<void> {
    const bodyFields = parsed.bodyOffset === undefined
      ? undefined
      : decodeTztBody(frame.bytes.subarray(parsed.bodyOffset), "request");
    const values = bodyFields?.values ?? {};
    const filename = findTztValue(values, ["filename", "FileName", "file", "filepath", "path"]);
    const urlpath = findTztValue(values, ["urlpath", "UrlPath", "url"]);
    // 手机请求通常没有 Reqno，只有完整 ReqTag；Win 会把这个完整 ReqTag 原样写回 Reqno。
    const reqNo = bodyFields?.rawReqNo ?? parsed.data ?? bodyFields?.reqNo ?? parsed.reqNo;
    const iPhoneKey = findTztValue(values, ["IphoneKey", "iPhoneKey"]);
    const candidates = [filename, filename === undefined ? undefined : `${filename}.d`, urlpath, urlpath === undefined ? undefined : `${urlpath}.d`]
      .filter((value): value is string => value !== undefined);
    const resource = this.projectPath === undefined ? undefined : await loadLocalResource(this.projectPath, candidates);
    const displayedFilename = (filename ?? urlpath ?? "").replace(/^\/+/, "").replace(/\//g, "\\");

    let responseValues: Record<string, string>;
    if (resource !== undefined) {
      responseValues = {
        Action: TZT_RESOURCE_DOWNLOAD_ACTION,
        ...(reqNo === undefined ? {} : { Reqno: reqNo }),
        ErrorNo: String(resource.payload.length),
        BinData: resource.payload.toString("base64"),
        Volume: String(resource.volume),
        ...(iPhoneKey === undefined ? {} : { iPhoneKey }),
      };
    } else {
      responseValues = {
        Action: TZT_RESOURCE_DOWNLOAD_ACTION,
        ...(reqNo === undefined ? {} : { Reqno: reqNo }),
        ErrorNo: filename === undefined && urlpath === undefined ? "-202006" : TZT_RESOURCE_DOWNLOAD_ERROR,
        ErrorMessage: filename === undefined && urlpath === undefined ? "没有指定请求的文件名！" : `服务器不支持该文件的下载！[文件名:${displayedFilename}]`,
        ...(iPhoneKey === undefined ? {} : { iPhoneKey }),
      };
    }

    const encodedBody = encodeTztBodyWithMetadata(responseValues, "response", { compress: resource !== undefined });
    const response = buildMobileTztResponse(frame, parsed, TZT_RESOURCE_DOWNLOAD_ACTION, encodedBody.body, encodedBody.metadata);
    if (response !== undefined && !client.destroyed) client.write(response);
  }

  /** B707 Action=255 使用 Win 版 Type=1 加密 K/V 应答，绝不转发到远端。 */
  private async respondToLocalB707Download(client: net.Socket, frame: TztFrame, parsed: ParsedB707Header): Promise<void> {
    let decoded: Record<string, string> = {};
    try {
      decoded = this.codec === undefined ? {} : normalizeTztParams(await this.codec.decode(frame.bytes));
    } catch {
      decoded = {};
    }
    const filename = findTztValue(decoded, ["filename", "FileName", "file", "filepath", "path"]);
    const urlpath = findTztValue(decoded, ["urlpath", "UrlPath", "url"]);
    const reqNo = findTztValue(decoded, ["Reqno", "ReqNo"]) ?? findTztValue(decoded, ["HandleSerialNo"]);
    const iPhoneKey = findTztValue(decoded, ["IphoneKey", "iPhoneKey"]);
    const candidates = [filename, filename === undefined ? undefined : `${filename}.d`, urlpath, urlpath === undefined ? undefined : `${urlpath}.d`]
      .filter((value): value is string => value !== undefined);
    const resource = this.projectPath === undefined ? undefined : await loadLocalResource(this.projectPath, candidates);
    const displayedFilename = (filename ?? urlpath ?? "").replace(/^\/+/, "").replace(/\//g, "\\");

    let responseValues: Record<string, string>;
    if (resource !== undefined) {
      responseValues = {
        Action: TZT_RESOURCE_DOWNLOAD_ACTION,
        ...(reqNo === undefined ? {} : { Reqno: reqNo }),
        ErrorNo: String(resource.payload.length),
        BinData: resource.payload.toString("base64"),
        Volume: String(resource.volume),
        ...(iPhoneKey === undefined ? {} : { iPhoneKey }),
      };
    } else if (filename === undefined && urlpath === undefined) {
      responseValues = {
        Action: TZT_RESOURCE_DOWNLOAD_ACTION,
        ErrorNo: "-202006",
        ErrorMessage: "没有指定请求的文件名！",
        ...(iPhoneKey === undefined ? {} : { iPhoneKey }),
      };
    } else {
      responseValues = {
        Action: TZT_RESOURCE_DOWNLOAD_ACTION,
        ...(reqNo === undefined ? {} : { Reqno: reqNo }),
        ErrorNo: TZT_RESOURCE_DOWNLOAD_ERROR,
        ErrorMessage: `服务器不支持该文件的下载！[文件名:${displayedFilename}]`,
        ...(iPhoneKey === undefined ? {} : { iPhoneKey }),
      };
    }

    const response = buildB707Response(frame, parsed, TZT_RESOURCE_DOWNLOAD_ACTION, encodeB707ResponseFields(responseValues));
    if (response !== undefined && !client.destroyed) client.write(response);
  }

  /** 手机端 DD07/E007 Action=3010：按本地 .d 文件尾 CRC 计算需要更新的资源。 */
  private async handleLocalMobileFileSync(
    connection: MutableLocalServerConnection,
    client: net.Socket,
    frame: TztFrame,
    parsed: ParsedTztHeader,
  ): Promise<void> {
    await this.appendTztRequestLog(connection, client, frame);
    const bodyFields = parsed.bodyOffset === undefined
      ? undefined
      : decodeTztBody(frame.bytes.subarray(parsed.bodyOffset), "request");
    const grid = findTztValue(bodyFields?.values ?? {}, ["GRID", "Grid"]);
    const reqNo = bodyFields?.rawReqNo ?? parsed.data ?? bodyFields?.reqNo ?? parsed.reqNo;
    const iPhoneKey = findTztValue(bodyFields?.values ?? {}, ["IphoneKey", "iPhoneKey"]);
    const changed = this.projectPath === undefined ? [] : await collectChangedLocalResources(this.projectPath, grid);
    const responseValues: Record<string, string> = { Action: TZT_FILE_SYNC_ACTION };
    if (reqNo !== undefined) responseValues.Reqno = reqNo;
    responseValues.ErrorNo = String(changed.length);
    if (changed.length > 0) responseValues.Grid = changed.join("\r\n");
    if (iPhoneKey !== undefined) responseValues.iPhoneKey = iPhoneKey;
    const encodedBody = encodeTztBodyWithMetadata(responseValues, "response");
    const response = buildMobileTztResponse(
      frame,
      parsed,
      TZT_FILE_SYNC_ACTION,
      encodedBody.body,
      encodedBody.metadata,
      reqNo === undefined ? undefined : Buffer.from(reqNo, "utf8"),
    );
    if (response !== undefined && !client.destroyed) {
      client.write(response);
      await this.queueTztResponseLog(connection, client, { bytes: response, magic: frame.magic, payloadBytes: response.readUInt32LE(2) });
    }
  }

  /** B707 Action=3010：与 DD07/E007 使用同一套本地文件清单比较逻辑。 */
  private async handleLocalB707FileSync(
    connection: MutableLocalServerConnection,
    client: net.Socket,
    frame: TztFrame,
    parsed: ParsedB707Header,
  ): Promise<void> {
    await this.appendTztRequestLog(connection, client, frame);
    let decoded: Record<string, string> = {};
    try {
      decoded = this.codec === undefined ? {} : normalizeTztParams(await this.codec.decode(frame.bytes));
    } catch {
      decoded = {};
    }
    const grid = findTztValue(decoded, ["GRID", "Grid"]);
    const reqNo = findTztValue(decoded, ["Reqno", "ReqNo"]) ?? findTztValue(decoded, ["HandleSerialNo"]);
    const changed = this.projectPath === undefined ? [] : await collectChangedLocalResources(this.projectPath, grid);
    const responseValues: Record<string, string> = { Action: TZT_FILE_SYNC_ACTION };
    if (reqNo !== undefined) responseValues.Reqno = reqNo;
    responseValues.ErrorNo = String(changed.length);
    if (changed.length > 0) responseValues.Grid = changed.join("\r\n");
    const response = buildB707Response(frame, parsed, TZT_FILE_SYNC_ACTION, encodeB707ResponseFields(responseValues));
    if (response !== undefined && !client.destroyed) {
      client.write(response);
      await this.queueTztResponseLog(connection, client, { bytes: response, magic: frame.magic, payloadBytes: response.readUInt32LE(2) });
    }
  }

  private connectionSnapshot(connection: MutableLocalServerConnection): LocalServerConnection {
    const connectedAt = Date.parse(connection.connectedAt);
    const live = connection.sockets.size > 0;
    let bytesIn = connection.bytesIn;
    let bytesOut = connection.bytesOut;
    for (const entry of connection.sockets) {
      bytesIn += entry.socket.bytesRead;
      bytesOut += entry.socket.bytesWritten;
    }
    return {
      id: connection.id,
      remoteAddress: connection.remoteAddress,
      remotePort: connection.remotePort,
      protocol: connection.protocol,
      connectedAt: connection.connectedAt,
      durationMs: live && !Number.isNaN(connectedAt) ? Math.max(0, Date.now() - connectedAt) : connection.durationMs,
      bytesIn,
      bytesOut,
      state: live ? connection.state : "closed",
      ...(connection.route === undefined ? {} : { route: connection.route }),
    };
  }

  private refreshConnectionState(connection: MutableLocalServerConnection): void {
    const protocols = [...connection.sockets].map((entry) => entry.protocol);
    if (protocols.includes("tcp")) connection.protocol = "tcp";
    else if (protocols.includes("http")) connection.protocol = "http";
    else connection.protocol = "pending";
    connection.state = protocols.some((protocol) => protocol !== "pending") ? "active" : "connecting";
  }

  private detachClientSocket(connection: MutableLocalServerConnection, clientSocket: LocalServerClientSocket): void {
    if (!connection.sockets.delete(clientSocket)) return;
    connection.bytesIn += clientSocket.socket.bytesRead;
    connection.bytesOut += clientSocket.socket.bytesWritten;
    if (connection.sockets.size === 0) {
      this.markConnectionClosed(connection, "info", `${connection.protocol === "pending" ? "客户端" : connection.protocol.toUpperCase()} 连接已断开`);
    } else {
      this.refreshConnectionState(connection);
    }
  }

  /** 保留断开连接的历史记录，并冻结断开时的持续时间和流量。 */
  private markConnectionClosed(connection: MutableLocalServerConnection, level: LocalServerLogEntry["level"], message: string): void {
    if (connection.state === "closed" && connection.sockets.size === 0) return;
    for (const entry of connection.sockets) {
      connection.bytesIn += entry.socket.bytesRead;
      connection.bytesOut += entry.socket.bytesWritten;
    }
    connection.sockets.clear();
    const connectedAt = Date.parse(connection.connectedAt);
    connection.durationMs = Number.isNaN(connectedAt) ? 0 : Math.max(0, Date.now() - connectedAt);
    connection.state = "closed";
    this.appendConnectionLog(connection, level, message);
    this.pruneConnections();
  }

  /** 连接历史只保留最近 100 条；优先淘汰最早断开的记录，不主动断开在线连接。 */
  private pruneConnections(): void {
    if (this.connections.size <= MAX_LOCAL_SERVER_CONNECTIONS) return;
    for (const [address, connection] of this.connections) {
      if (this.connections.size <= MAX_LOCAL_SERVER_CONNECTIONS) break;
      if (connection.state === "closed") this.connections.delete(address);
    }
  }

  private appendConnectionLog(connection: MutableLocalServerConnection, level: LocalServerLogEntry["level"], message: string): void {
    const snapshot = this.connectionSnapshot(connection);
    this.appendLog({
      level,
      kind: "connection",
      message,
      ...(snapshot.protocol === "pending" ? {} : { protocol: snapshot.protocol }),
      connectionId: snapshot.id,
      remoteAddress: `${snapshot.remoteAddress}:${snapshot.remotePort}`,
      ...(snapshot.route === undefined ? {} : { route: snapshot.route }),
      durationMs: snapshot.durationMs,
      bytesIn: snapshot.bytesIn,
      bytesOut: snapshot.bytesOut,
      json: JSON.stringify({ type: "connection", ...snapshot }, null, 2),
    });
  }

  /**
   * 把内部 HttpProxy 的日志转换为本地服务器日志。
   *
   * @param entry HttpProxy 产生的请求日志；Mock 命中时会携带 mockRuleId 或 mockRuleName。
   * Mock 规则直接应答时不会访问上游路由，日志中需要保留该标记便于与真实转发区分。
   */
  private handleHttpLog(entry: LogEntry): void {
    const action = actionFromParams(entry.requestParams);
    if (shouldSkipLocalServerLog(action)) return;
    // 任意一个 Mock 标识存在都代表规则已命中；否则该请求继续进入本地 Action 或上游转发。
    const mock = entry.mockRuleId !== undefined || entry.mockRuleName !== undefined;
    const request = {
      method: entry.message.split(" ")[0],
      path: entry.requestPath,
      params: parseJsonText(entry.requestParams),
    };
    const response = entry.responseData === undefined ? undefined : {
      statusCode: entry.statusCode,
      body: parseJsonText(entry.responseData),
    };
    const statusText = entry.statusCode === undefined ? "" : ` → ${entry.statusCode}`;
    this.appendLog({
      level: entry.level,
      kind: "request",
      message: `${action === undefined ? entry.message : `${entry.message} · Action=${action}`}${statusText}`,
      ...(mock ? { mock: true } : {}),
      ...(entry.mockRuleName === undefined ? {} : { mockRuleName: entry.mockRuleName }),
      ...(entry.mockRuleId === undefined ? {} : { mockRuleId: entry.mockRuleId }),
      protocol: "http",
      ...(action === undefined ? {} : { action }),
      ...(entry.requestPath === undefined ? {} : { requestPath: entry.requestPath }),
      ...(entry.requestParams === undefined ? {} : { requestParams: entry.requestParams }),
      ...(entry.responseData === undefined ? {} : { responseData: entry.responseData }),
      ...(entry.statusCode === undefined ? {} : { statusCode: entry.statusCode }),
      ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
      json: JSON.stringify({
        source: "local-service",
        mock,
        ...(entry.mockRuleName === undefined ? {} : { mockRuleName: entry.mockRuleName }),
        action,
        request,
        ...(response === undefined ? {} : { response }),
        statusCode: entry.statusCode,
        durationMs: entry.durationMs,
      }, null, 2),
    });
    this.onLog?.(entry);
  }

  /** 解密手机 TZT 请求 Body，完整记录业务入参；控制类 Action=46 不进入日志。 */
  private async appendTztRequestLog(
    connection: MutableLocalServerConnection,
    client: net.Socket,
    frame: TztFrame,
    mockRule?: MockRule,
  ): Promise<LocalServerLogEntry | undefined> {
    const parsed = parseMobileTztHeader(frame.bytes, frame.magic);
    let bodyFields: TztBodyFields | undefined;
    let decoded: Record<string, unknown> | undefined;
    if (frame.magic === "B707") {
      try {
        decoded = this.codec === undefined ? undefined : await this.codec.decode(frame.bytes);
      } catch {
        decoded = undefined;
      }
    } else if (parsed?.bodyOffset !== undefined) {
      bodyFields = decodeTztBody(frame.bytes.subarray(parsed.bodyOffset), "request");
    }

    const matchKeys = readTztMatchKeys(parsed, bodyFields, decoded);
    const action = matchKeys.action;
    const reqNo = matchKeys.reqNo;
    if (shouldSkipLocalServerLog(action)) return undefined;

    const bodyParams = bodyFields?.values ?? normalizeTztParams(decoded);
    if (action === undefined && reqNo === undefined && matchKeys.handleSerialNo === undefined
      && Object.keys(bodyParams).length === 0 && parsed?.data === undefined) return undefined;
    const params: Record<string, string> = { ...bodyParams };
    if (action !== undefined) params.Action = action;
    if (reqNo !== undefined) params.Reqno = reqNo;
    if (Object.keys(bodyParams).length === 0 && parsed?.data !== undefined) params.ReqTag = parsed.data;

    const remoteAddress = `${normalizeRemoteAddress(client.remoteAddress)}:${client.remotePort ?? 0}`;
    const suffix = [
      action === undefined ? undefined : `Action=${action}`,
      reqNo === undefined ? undefined : `Reqno=${reqNo}`,
    ].filter((value): value is string => value !== undefined).join(" · ");
    const log = this.appendLog({
      level: "info",
      kind: "request",
      message: `TZT 请求${suffix.length === 0 ? "" : ` · ${suffix}`}`,
      ...(mockRule === undefined ? {} : { mock: true, mockRuleName: mockRule.name, mockRuleId: mockRule.id }),
      protocol: "tcp",
      connectionId: connection.id,
      remoteAddress,
      ...(connection.route === undefined ? {} : { route: connection.route }),
      ...(action === undefined ? {} : { action }),
      bytesIn: frame.bytes.length,
      requestParams: `POST /tzt\n\n${new URLSearchParams(params).toString()}`,
      json: JSON.stringify({
        type: "request",
        protocol: "tzt",
        IP: remoteAddress,
        ...(action === undefined ? {} : { Action: action }),
        ...(reqNo === undefined ? {} : { Reqno: reqNo }),
        request: params,
        ...(mockRule === undefined ? {} : { mock: true, mockRuleName: mockRule.name, mockRuleId: mockRule.id }),
        ...(connection.route === undefined ? {} : { route: connection.route }),
        connectionId: connection.id,
      }, null, 2),
    });
    if (log !== undefined && (action !== undefined || reqNo !== undefined || matchKeys.handleSerialNo !== undefined)) {
      this.enqueuePendingTztRequest(client, log.id, params, matchKeys);
    }
    return log;
  }

  /**
   * 解密上游应答并优先合并回对应的 TZT 请求日志。
   * Reqno、HandleSerialNo 或同 Action 能唯一匹配到待应答请求时，请求与应答以一条记录展示；
   * 无法匹配的应答仍独立保留，且不会误消费其它请求。
   */
  private async appendTztResponse(
    connection: MutableLocalServerConnection,
    client: net.Socket,
    frame: TztFrame,
  ): Promise<void> {
    const parsed = parseMobileTztHeader(frame.bytes, frame.magic);
    let bodyFields: TztBodyFields | undefined;
    let decoded: Record<string, unknown> | undefined;
    if (frame.magic === "B707") {
      try {
        decoded = this.codec === undefined ? undefined : await this.codec.decode(frame.bytes);
      } catch {
        decoded = undefined;
      }
    } else if (parsed?.bodyOffset !== undefined) {
      bodyFields = decodeTztBody(frame.bytes.subarray(parsed.bodyOffset), "response");
    }

    const hasPayload = bodyFields !== undefined || decoded !== undefined || parsed?.data !== undefined;
    if (!hasPayload) return;
    const matchKeys = readTztMatchKeys(parsed, bodyFields, decoded);
    const action = matchKeys.action;
    if (shouldSkipLocalServerLog(action)) return;
    const reqNo = matchKeys.reqNo;
    const bodyParams = bodyFields?.values ?? normalizeTztParams(decoded);
    const errorNo = bodyFields?.errorNo ?? findTztValue(bodyParams, ["ErrorNo", "ERRORNO"]);
    const params: Record<string, string> = { ...bodyParams };
    if (action !== undefined && params.Action === undefined) params.Action = action;
    if (reqNo !== undefined && params.Reqno === undefined && params.ReqNo === undefined) params.Reqno = reqNo;
    if (Object.keys(bodyParams).length === 0 && parsed?.data !== undefined) params.ReqTag = parsed.data;

    let durationMs: number | undefined;
    const pendingRequest = this.takePendingTztRequest(client, matchKeys);
    const requestLog = pendingRequest === undefined
      ? undefined
      : this.logEntries.find((entry) => entry.id === pendingRequest.logId);
    if (requestLog !== undefined) {
      const startedAt = Date.parse(requestLog.timestamp);
      if (Number.isFinite(startedAt)) durationMs = Math.max(0, Date.now() - startedAt);
    }

    const remoteAddress = `${normalizeRemoteAddress(connection.remoteAddress)}:${connection.remotePort}`;
    const suffix = [
      action === undefined ? undefined : `Action=${action}`,
      reqNo === undefined ? undefined : `Reqno=${reqNo}`,
      errorNo === undefined ? undefined : `ErrorNo=${errorNo}`,
    ].filter((value): value is string => value !== undefined).join(" · ");

    if (requestLog !== undefined && pendingRequest !== undefined) {
      const responseReqNo = reqNo ?? pendingRequest.reqNo ?? pendingRequest.handleSerialNo;
      const responseData = JSON.stringify(params, null, 2);
      this.updateLogEntry(requestLog, {
        responseData,
        ...(durationMs === undefined ? {} : { durationMs }),
        bytesOut: frame.bytes.length,
        json: JSON.stringify({
          type: "exchange",
          protocol: "tzt",
          ...(requestLog.mock === true ? { mock: true } : {}),
          ...(requestLog.mockRuleName === undefined ? {} : { mockRuleName: requestLog.mockRuleName }),
          ...(requestLog.mockRuleId === undefined ? {} : { mockRuleId: requestLog.mockRuleId }),
          IP: requestLog.remoteAddress ?? `${normalizeRemoteAddress(connection.remoteAddress)}:${connection.remotePort}`,
          ...(action === undefined ? {} : { Action: action }),
          ...(responseReqNo === undefined ? {} : { Reqno: responseReqNo }),
          ...(errorNo === undefined ? {} : { ErrorNo: errorNo }),
          request: pendingRequest.request,
          response: params,
          ...(durationMs === undefined ? {} : { durationMs }),
          ...(connection.route === undefined ? {} : { route: connection.route }),
          connectionId: connection.id,
        }, null, 2),
      });
      return;
    }

    this.appendLog({
      level: "info",
      kind: "response",
      message: `TZT 应答${suffix.length === 0 ? "" : ` · ${suffix}`}`,
      protocol: "tcp",
      connectionId: connection.id,
      remoteAddress,
      ...(connection.route === undefined ? {} : { route: connection.route }),
      ...(action === undefined ? {} : { action }),
      ...(durationMs === undefined ? {} : { durationMs }),
      bytesOut: frame.bytes.length,
      responseData: JSON.stringify(params, null, 2),
      json: JSON.stringify({
        type: "response",
        protocol: "tzt",
        IP: remoteAddress,
        ...(action === undefined ? {} : { Action: action }),
        ...(reqNo === undefined ? {} : { Reqno: reqNo }),
        ...(errorNo === undefined ? {} : { ErrorNo: errorNo }),
        response: params,
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(connection.route === undefined ? {} : { route: connection.route }),
        connectionId: connection.id,
      }, null, 2),
    });
  }

  /** 把已记录的请求挂到实际客户端 socket 的待匹配队列，供后续应答一一消费。 */
  private enqueuePendingTztRequest(
    client: net.Socket,
    logId: string,
    request: Record<string, string>,
    keys: TztMatchKeys,
  ): void {
    const pendingRequest: PendingTztRequest = { logId, request, ...keys };
    const queue = this.pendingTztRequests.get(client);
    if (queue === undefined) this.pendingTztRequests.set(client, [pendingRequest]);
    else queue.push(pendingRequest);
  }

  /**
   * 按配对键从同一 socket 消费最早的一条待匹配请求。
   * 明确携带 Reqno 或 HandleSerialNo 时只做精确匹配，未命中不降级按 Action 误配。
   */
  private takePendingTztRequest(client: net.Socket, keys: TztMatchKeys): PendingTztRequest | undefined {
    const queue = this.pendingTztRequests.get(client);
    if (queue === undefined || queue.length === 0) return undefined;
    let index = -1;
    if (keys.reqNo !== undefined) {
      index = queue.findIndex((pending) => pending.reqNo === keys.reqNo);
    } else if (keys.handleSerialNo !== undefined) {
      index = queue.findIndex((pending) => pending.handleSerialNo === keys.handleSerialNo);
    } else if (keys.action !== undefined) {
      index = queue.findIndex((pending) => pending.action === keys.action);
    }
    if (index < 0) return undefined;
    const [pendingRequest] = queue.splice(index, 1);
    if (queue.length === 0) this.pendingTztRequests.delete(client);
    return pendingRequest;
  }

  private appendIncompleteTztRequestLog(connection: MutableLocalServerConnection, client: net.Socket, frame: IncompleteTztFrame): void {
    const parsed = parseMobileTztHeader(frame.bytes, frame.magic);
    if (shouldSkipLocalServerLog(parsed?.action)) return;
    const remoteAddress = `${normalizeRemoteAddress(client.remoteAddress)}:${client.remotePort ?? 0}`;
    const suffix = [
      parsed?.action === undefined ? undefined : `Action=${parsed.action}`,
      parsed?.reqNo === undefined ? undefined : `Reqno=${parsed.reqNo}`,
    ].filter((value): value is string => value !== undefined).join(" · ");
    this.appendLog({
      level: "warn",
      kind: "request",
      message: `TZT 请求${suffix.length === 0 ? "" : ` · ${suffix}`} · 帧不完整`,
      protocol: "tcp",
      connectionId: connection.id,
      remoteAddress,
      ...(connection.route === undefined ? {} : { route: connection.route }),
      ...(parsed?.action === undefined ? {} : { action: parsed.action }),
      bytesIn: frame.bytes.length,
      json: JSON.stringify({
        type: "request",
        protocol: "tzt",
        incomplete: true,
        IP: remoteAddress,
        ...(parsed?.action === undefined ? {} : { Action: parsed.action }),
        ...(parsed?.reqNo === undefined ? {} : { Reqno: parsed.reqNo }),
        ...(connection.route === undefined ? {} : { route: connection.route }),
        connectionId: connection.id,
      }, null, 2),
    });
  }

  private appendLog(entry: Omit<LocalServerLogEntry, "id" | "timestamp">): LocalServerLogEntry | undefined {
    // 页面只保留真实请求与应答；启动、连接和上游状态由连接列表及错误提示承载。
    if (entry.kind !== "request" && entry.kind !== "response") return undefined;
    const record: LocalServerLogEntry = {
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      ...entry,
    };
    this.logEntries.push(record);
    this.logBytes += localServerLogEntryBytes(record);
    this.trimLogs();
    return record;
  }

  /** 更新既有日志并同步维护字节计数；用于把 TZT 应答合并回请求记录。 */
  private updateLogEntry(record: LocalServerLogEntry, patch: Partial<Omit<LocalServerLogEntry, "id" | "timestamp">>): void {
    this.logBytes -= localServerLogEntryBytes(record);
    Object.assign(record, patch);
    this.logBytes += localServerLogEntryBytes(record);
    this.trimLogs();
  }

  private trimLogs(): void {
    while (this.logEntries.length > MAX_LOCAL_SERVER_LOGS || this.logBytes > MAX_LOCAL_SERVER_LOG_BYTES) {
      const removed = this.logEntries.shift();
      if (removed === undefined) break;
      this.logBytes -= localServerLogEntryBytes(removed);
      for (const [key, requests] of this.pendingTztRequests) {
        const remaining = requests.filter((request) => request.logId !== removed.id);
        if (remaining.length === 0) this.pendingTztRequests.delete(key);
        else if (remaining.length !== requests.length) this.pendingTztRequests.set(key, remaining);
      }
    }
  }
}
