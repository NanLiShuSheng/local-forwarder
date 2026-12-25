import { randomBytes } from "node:crypto";
import { crc32, deflateSync, inflateSync } from "node:zlib";

/** TZT 业务 Body 的固定基础密钥；真实随机字节会覆盖其中四个位置。 */
const TZT_BASE_KEY = Buffer.from("30123986980765266589765895232064", "ascii");
/** Win 版 B707 Type=1 应答的 K/V 固定密钥；与请求明文 K/V 不同。 */
const TZT_B707_RESPONSE_KEY = Buffer.from("25DCFFA558340DE56F6B9C6A0342DD76", "ascii");
const TZT_BODY_OVERHEAD = 10;
const TZT_MAX_BODY_BYTES = 16 * 1024 * 1024;
const TZT_MAX_INFLATED_BYTES = 32 * 1024 * 1024;
const TZT_MAX_KEY_BYTES = 1024;
const TZT_B707_MAX_KEY_BYTES = 255;

/** 将一个字节的高、低半字节互换；Win 版 Body 校验头使用该变换。 */
function swapNibbles(value: number): number {
  return ((value << 4) | (value >>> 4)) & 0xff;
}

/**
 * 生成 Win 版 Body 的 3 字节校验头和 3 字节校验尾。
 * 校验值是 RC4 密文的 CRC32，头部和尾部分别使用固定异或与半字节交换。
 */
function buildBodyChecksum(ciphertext: Buffer): { header: Buffer; trailer: Buffer } {
  const checksum = crc32(ciphertext) >>> 0;
  const byte1 = (checksum >>> 8) & 0xff;
  const byte2 = (checksum >>> 16) & 0xff;
  return {
    header: Buffer.from([
      (checksum & 0xff) ^ 0x5f,
      swapNibbles(byte1),
      swapNibbles(byte2),
    ]),
    trailer: Buffer.from([
      byte1 ^ 0x74,
      byte2 ^ 0x7a,
      ((checksum >>> 24) & 0xff) ^ 0x74,
    ]),
  };
}

export type TztBodyDirection = "request" | "response";

/** 解密并解析后的 TZT Body；values 保留协议中的全部键值对。 */
export interface TztBodyFields {
  values: Record<string, string>;
  action?: string;
  /** 协议中的原始 Reqno；应答必须原样回传，不能取其中的短序号。 */
  rawReqNo?: string;
  reqNo?: string;
  errorNo?: string;
  errorMessage?: string;
}

/** DD07/E007 Body 编码结果；metadata 对应 Data 后的 6 字节扩展头。 */
export interface EncodedTztBody {
  body: Buffer;
  metadata: Buffer;
  /** 压缩前 K/V 明文的长度，写入 metadata offset 2。 */
  plaintextLength: number;
  compressed: boolean;
}

/** 控制 DD07/E007 Body 是否先做 zlib 压缩。 */
export interface TztBodyEncodeOptions {
  compress?: boolean;
}

/** 不区分大小写读取协议字段，兼容不同客户端的大小写写法。 */
export function findTztValue(values: Record<string, string>, names: string[]): string | undefined {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  for (const [key, value] of Object.entries(values)) {
    if (wanted.has(key.toLowerCase()) && value !== "") return value;
  }
  return undefined;
}

/** 请求与应答使用不同的随机字节插入位置，这是抓包中两套密钥的来源。 */
function buildBodyKey(random: Buffer, direction: TztBodyDirection): Buffer {
  const key = Buffer.from(TZT_BASE_KEY);
  if (direction === "request") {
    key[1] = random[0] ?? 0;
    key[2] = random[1] ?? 0;
    key[4] = random[2] ?? 0;
    key[7] = random[3] ?? 0;
  } else {
    key[0] = random[0] ?? 0;
    key[2] = random[1] ?? 0;
    key[3] = random[2] ?? 0;
    key[6] = random[3] ?? 0;
  }
  return key;
}

/**
 * Win 版 RC4 的初态是 S[i] = i + 1，循环后等价于把标准 0..255 状态整体旋转一位。
 * 直接使用标准 RC4 会得到乱码，因此这里必须保留该初态。
 */
function rc4Rotated(key: Buffer, data: Buffer): Buffer {
  const state = new Uint8Array(256);
  for (let index = 0; index < 256; index += 1) state[index] = (index + 1) & 0xff;
  let j = 0;
  for (let index = 0; index < 256; index += 1) {
    j = (j + state[index] + key[index % key.length]) & 0xff;
    const swap = state[index];
    state[index] = state[j];
    state[j] = swap;
  }
  const output = Buffer.alloc(data.length);
  let i = 0;
  j = 0;
  for (let index = 0; index < data.length; index += 1) {
    i = (i + 1) & 0xff;
    j = (j + state[i]) & 0xff;
    const swap = state[i];
    state[i] = state[j];
    state[j] = swap;
    output[index] = data[index] ^ state[(state[i] + state[j]) & 0xff];
  }
  return output;
}

function decodeText(bytes: Buffer): string | undefined {
  if (bytes.length === 0) return "";
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder("gbk", { fatal: true }).decode(bytes);
    } catch {
      return undefined;
    }
  }
}

function maybeInflate(bytes: Buffer): Buffer {
  if (bytes.length < 2 || bytes[0] !== 0x78) return bytes;
  try {
    return inflateSync(bytes, { maxOutputLength: TZT_MAX_INFLATED_BYTES });
  } catch {
    return bytes;
  }
}

/** 解析 [u16le keyLength][key][u32le valueLength][value] 序列。 */
function parseKeyValues(bytes: Buffer): Record<string, string> | undefined {
  const values: Record<string, string> = {};
  let offset = 0;
  while (offset < bytes.length) {
    if (bytes.length - offset < 2) return undefined;
    const keyLength = bytes.readUInt16LE(offset);
    offset += 2;
    if (keyLength === 0 || keyLength > TZT_MAX_KEY_BYTES || keyLength > bytes.length - offset) return undefined;
    const key = decodeText(bytes.subarray(offset, offset + keyLength));
    offset += keyLength;
    if (key === undefined || key === "" || bytes.length - offset < 4) return undefined;
    const valueLength = bytes.readUInt32LE(offset);
    offset += 4;
    if (valueLength > bytes.length - offset) return undefined;
    const value = decodeText(bytes.subarray(offset, offset + valueLength));
    offset += valueLength;
    if (value === undefined) return undefined;
    values[key] = value;
  }
  return values;
}

/** 编码 TZT Body 的 K/V 段，与 decodeTztBody 的解析格式保持一致。 */
function encodeKeyValues(values: Record<string, string>): Buffer {
  const chunks: Buffer[] = [];
  for (const [key, value] of Object.entries(values)) {
    const keyBytes = Buffer.from(key, "utf8");
    const valueBytes = Buffer.from(value, "utf8");
    if (keyBytes.length === 0 || keyBytes.length > 0xffff || valueBytes.length > 0xffffffff) {
      throw new Error("TZT body field is too large");
    }
    const keyLength = Buffer.alloc(2);
    keyLength.writeUInt16LE(keyBytes.length);
    const valueLength = Buffer.alloc(4);
    valueLength.writeUInt32LE(valueBytes.length);
    chunks.push(keyLength, keyBytes, valueLength, valueBytes);
  }
  return Buffer.concat(chunks);
}

/** B707 的 K/V 键长度是 u8，不能复用 DD07/E007 的 u16 编码。 */
function encodeB707KeyValues(values: Record<string, string>): Buffer {
  const chunks: Buffer[] = [];
  for (const [key, value] of Object.entries(values)) {
    const keyBytes = Buffer.from(key, "utf8");
    const valueBytes = Buffer.from(value, "utf8");
    if (keyBytes.length === 0 || keyBytes.length > TZT_B707_MAX_KEY_BYTES || valueBytes.length > 0xffffffff) {
      throw new Error("TZT B707 body field is too large");
    }
    const keyLength = Buffer.alloc(1);
    keyLength.writeUInt8(keyBytes.length);
    const valueLength = Buffer.alloc(4);
    valueLength.writeUInt32LE(valueBytes.length);
    chunks.push(keyLength, keyBytes, valueLength, valueBytes);
  }
  return Buffer.concat(chunks);
}

/** 从 ReqTag 的第二个等号分段读取请求序号，例如 a=6=2=... -> 6。 */
function reqNoFromReqTag(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const segment = value.split("=")[1];
  return segment !== undefined && /^\d+$/.test(segment) ? segment : undefined;
}

/** 部分应答把完整 ReqTag 写进 Reqno；日志和配对统一使用其中的短序号。 */
export function normalizeReqNo(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (/^\d+$/.test(value)) return value;
  return reqNoFromReqTag(value) ?? value;
}

/**
 * 解密一帧 DD07/E007 的业务 Body。
 * Body 结构：4 字节随机数 + 3 字节校验 + RC4 密文 + 3 字节尾部校验。
 * 明文可能直接是 K/V，也可能是 zlib 压缩后的 K/V，两种都兼容。
 */
export function decodeTztBody(body: Buffer, direction: TztBodyDirection): TztBodyFields | undefined {
  if (body.length <= TZT_BODY_OVERHEAD || body.length > TZT_MAX_BODY_BYTES) return undefined;
  const random = body.subarray(0, 4);
  const ciphertext = body.subarray(7, body.length - 3);
  const plaintext = maybeInflate(rc4Rotated(buildBodyKey(random, direction), ciphertext));
  const values = parseKeyValues(plaintext);
  if (values === undefined) return undefined;
  const action = findTztValue(values, ["Action"]);
  const rawReqNo = findTztValue(values, ["Reqno", "ReqNo"]);
  const reqNo = normalizeReqNo(rawReqNo) ?? reqNoFromReqTag(findTztValue(values, ["ReqTag"]));
  const errorNo = findTztValue(values, ["ErrorNo"]);
  const errorMessage = findTztValue(values, ["ErrorMessage", "ErrorMsg"]);
  return {
    values,
    ...(action === undefined ? {} : { action }),
    ...(rawReqNo === undefined ? {} : { rawReqNo }),
    ...(reqNo === undefined ? {} : { reqNo }),
    ...(errorNo === undefined ? {} : { errorNo }),
    ...(errorMessage === undefined ? {} : { errorMessage }),
  };
}

/**
 * 编码一帧 DD07/E007 的业务 Body。
 * Win 版结构：4 字节随机键 + 3 字节校验头 + RC4 密文 + 3 字节校验尾。
 */
export function encodeTztBodyWithMetadata(
  values: Record<string, string>,
  direction: TztBodyDirection,
  options: TztBodyEncodeOptions = {},
): EncodedTztBody {
  // Win 版使用 rand()%255+1 生成四个随机字节，随机值范围是 1..255。
  const random = Buffer.from(Array.from(randomBytes(4), (byte) => (byte % 255) + 1));
  const plaintext = encodeKeyValues(values);
  const compressed = options.compress === true;
  const payload = compressed ? deflateSync(plaintext) : plaintext;
  const metadata = Buffer.alloc(6);
  if (compressed) metadata.writeUInt32LE(plaintext.length, 2);
  const ciphertext = rc4Rotated(buildBodyKey(random, direction), payload);
  const checksum = buildBodyChecksum(ciphertext);
  return {
    body: Buffer.concat([
      random,
      checksum.header,
      ciphertext,
      checksum.trailer,
    ]),
    metadata,
    plaintextLength: plaintext.length,
    compressed,
  };
}

/** 兼容既有调用方，只返回 DD07/E007 Body 字节。 */
export function encodeTztBody(
  values: Record<string, string>,
  direction: TztBodyDirection,
  options: TztBodyEncodeOptions = {},
): Buffer {
  return encodeTztBodyWithMetadata(values, direction, options).body;
}

/**
 * 编码 Win 版 B707 Type=1 应答的加密 K/V 段。
 * 真实服务器对 K/V 使用固定密钥的变体 RC4，帧头、Data 和字段顺序由调用方组装。
 */
export function encodeB707ResponseFields(values: Record<string, string>): Buffer {
  return rc4Rotated(TZT_B707_RESPONSE_KEY, encodeB707KeyValues(values));
}
