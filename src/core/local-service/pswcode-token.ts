import crypto from "node:crypto";

const TOKEN_KEY = Buffer.from("Ver0601", "ascii");

export interface ParsedPswCodeToken {
  ok: boolean;
  error?: string;
  random?: string;
  timestamp?: Date;
  answer?: string;
  display?: string;
}

export interface PswCodeTokenValidation extends ParsedPswCodeToken {
  ok: boolean;
}

/** 纯 JS RC4，避免依赖 OpenSSL 3 中可能被禁用的 RC4 算法。 */
function rc4(key: Buffer, input: Buffer): Buffer {
  const state = new Uint8Array(256);
  for (let index = 0; index < 256; index += 1) state[index] = index;
  let j = 0;
  for (let index = 0; index < 256; index += 1) {
    j = (j + state[index]! + key[index % key.length]!) & 0xff;
    [state[index], state[j]] = [state[j]!, state[index]!];
  }
  const output = Buffer.alloc(input.length);
  let i = 0;
  j = 0;
  for (let index = 0; index < input.length; index += 1) {
    i = (i + 1) & 0xff;
    j = (j + state[i]!) & 0xff;
    [state[i], state[j]] = [state[j]!, state[i]!];
    output[index] = input[index]! ^ state[(state[i]! + state[j]!) & 0xff]!;
  }
  return output;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** 旧模块使用本地时间 `yyyymmddhhnnss`。 */
export function formatLocalTimestamp(date: Date): string {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function parseLocalTimestamp(value: string): Date | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value);
  if (match === null) return undefined;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const date = new Date(year, month - 1, day, hour, minute, second);
  if (
    date.getFullYear() !== year
    || date.getMonth() !== month - 1
    || date.getDate() !== day
    || date.getHours() !== hour
    || date.getMinutes() !== minute
    || date.getSeconds() !== second
  ) return undefined;
  return date;
}

function decodeBase64(value: string): Buffer | undefined {
  const trimmed = value.trim();
  if (trimmed === "" || !/^[A-Za-z0-9+/]*={0,2}$/.test(trimmed)) return undefined;
  const padded = trimmed.padEnd(Math.ceil(trimmed.length / 4) * 4, "=");
  try {
    return Buffer.from(padded, "base64");
  } catch {
    return undefined;
  }
}

/** 生成 `Base64(RC4("%d|%s|%d|%s|", "Ver0601"))` 格式的验证码令牌。 */
export function createPswCodeToken(answer: string, display: string, now = new Date()): string {
  const random = String(crypto.randomInt(0, 100_000_000));
  const plaintext = `${random}|${formatLocalTimestamp(now)}|${answer}|${display}|`;
  return rc4(TOKEN_KEY, Buffer.from(plaintext, "utf8")).toString("base64");
}

export function parsePswCodeToken(token: string): ParsedPswCodeToken {
  const encrypted = decodeBase64(token);
  if (encrypted === undefined) return { ok: false, error: "验证码令牌格式无效" };
  let plaintext: string;
  try {
    plaintext = rc4(TOKEN_KEY, encrypted).toString("utf8");
  } catch {
    return { ok: false, error: "验证码令牌无法解密" };
  }
  const parts = plaintext.split("|");
  if (parts.length < 4) return { ok: false, error: "验证码令牌内容无效" };
  const [random, timestampText, answer, display] = parts;
  const timestamp = parseLocalTimestamp(timestampText ?? "");
  if (random === undefined || random === "" || timestamp === undefined || answer === undefined || display === undefined) {
    return { ok: false, error: "验证码令牌内容无效" };
  }
  return { ok: true, random, timestamp, answer, display };
}

/** 校验验证码；未来时间、非法日期和超过 TokenTime 的令牌都会失败。 */
export function validatePswCodeToken(token: string, code: string, tokenTimeSeconds: number, now = new Date()): PswCodeTokenValidation {
  const parsed = parsePswCodeToken(token);
  if (!parsed.ok || parsed.timestamp === undefined || parsed.answer === undefined) return parsed;
  const ageMs = now.getTime() - parsed.timestamp.getTime();
  if (ageMs < -1000) return { ...parsed, ok: false, error: "验证码令牌时间无效" };
  if (tokenTimeSeconds > 0 && ageMs > tokenTimeSeconds * 1000) return { ...parsed, ok: false, error: "验证码已过期" };
  if (parsed.answer.trim().toLowerCase() !== code.trim().toLowerCase()) return { ...parsed, ok: false, error: "验证码错误" };
  return { ...parsed, ok: true };
}
