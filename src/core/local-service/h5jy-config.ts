import crypto, { type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { extractModulusHex, IniDocument, normalizeHex, readIniText, resolveConfiguredPath } from "./ini";

/** H5JY 登录/注册动作；这些动作会先校验验证码，再解密密码字段。 */
export const H5JY_LOGIN_ACTIONS = new Set(["100", "104", "105", "112", "345", "346", "45061"]);
/** 需要 RSA 解密的字段名，统一按大小写不敏感匹配。 */
export const H5JY_ENCRYPTED_FIELDS = ["5", "47", "0x2f", "oldpassword", "27", "0x1b", "32", "0x20", "33", "0x21", "otcpassword"] as const;

export interface H5JyKeyPair {
  id: string;
  modulusHex: string;
  privateKey: KeyObject;
}

export interface H5JyLoadedConfig {
  pairs: H5JyKeyPair[];
  modulusCount: number;
  privateKeyCount: number;
  error?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 将 `01`、`1` 等段名归一为同一个查找键。 */
export function normalizeKeyId(id: string): string {
  return id.trim().toLowerCase().replace(/^0+(?=\d)/, "");
}

function modulusFromPrivateKey(key: KeyObject): string | undefined {
  try {
    const jwk = key.export({ format: "jwk" }) as { n?: unknown };
    if (typeof jwk.n !== "string") return undefined;
    return normalizeHex(Buffer.from(jwk.n, "base64url").toString("hex"));
  } catch {
    return undefined;
  }
}

/**
 * 加载 H5JY.ini 及其公钥/私钥文件。
 * 内置 INI 中的相对路径由用户选择的加密目录解析，同时兼容选择 hscomm32
 * 根目录或 openssl 子目录两种情况。
 * 文件缺失或格式错误只记录到状态，不抛出异常，避免阻止代理启动。
 */
export async function loadH5JyConfig(iniPath: string, encryptionDirectory?: string): Promise<H5JyLoadedConfig> {
  const result: H5JyLoadedConfig = { pairs: [], modulusCount: 0, privateKeyCount: 0 };
  if (iniPath.trim() === "") return { ...result, error: "未配置 H5JY.ini" };
  const encryptionRoot = encryptionDirectory?.trim();
  if (encryptionDirectory !== undefined && encryptionRoot === "") {
    return { ...result, error: "未配置加密目录" };
  }

  let text: string;
  try {
    text = await readIniText(iniPath);
  } catch (error) {
    return { ...result, error: `读取 H5JY.ini 失败：${errorMessage(error)}` };
  }

  const ini = IniDocument.parse(text);
  const modulusEntries = ini.section("Modulus");
  const privateEntries = ini.section("PrivateKey");
  result.modulusCount = Object.keys(modulusEntries).length;
  result.privateKeyCount = Object.keys(privateEntries).length;
  if (result.privateKeyCount === 0) return { ...result, error: "H5JY.ini 缺少 [PrivateKey] 密钥段" };
  // 以加密目录作为相对路径基准；未传加密目录时保留旧的 INI 同级解析行为。
  const resolutionIniPath = encryptionRoot === undefined || encryptionRoot === ""
    ? iniPath
    : path.join(encryptionRoot, "H5JY.ini");

  const errors: string[] = [];
  const moduli = new Map<string, string>();
  for (const [id, rawPath] of Object.entries(modulusEntries)) {
    const resolved = await resolveConfiguredPath(rawPath, resolutionIniPath);
    if (resolved === undefined) {
      errors.push(`模数 ${id} 路径为空`);
      continue;
    }
    let content: string;
    try {
      content = await readFile(resolved, "utf8");
    } catch (error) {
      errors.push(`无法读取模数文件 ${id}：${errorMessage(error)}`);
      continue;
    }
    const modulus = extractModulusHex(content);
    const normalized = modulus === undefined ? undefined : normalizeHex(modulus);
    if (normalized === undefined) {
      errors.push(`模数文件 ${id} 缺少合法的 Modulus= 十六进制行`);
      continue;
    }
    moduli.set(normalizeKeyId(id), normalized);
  }

  const pairs: H5JyKeyPair[] = [];
  for (const [id, rawPath] of Object.entries(privateEntries)) {
    const resolved = await resolveConfiguredPath(rawPath, resolutionIniPath);
    if (resolved === undefined) {
      errors.push(`私钥 ${id} 路径为空`);
      continue;
    }
    let pem: string;
    try {
      pem = await readFile(resolved, "utf8");
    } catch (error) {
      errors.push(`无法读取私钥文件 ${id}：${errorMessage(error)}`);
      continue;
    }
    let privateKey: KeyObject;
    try {
      privateKey = crypto.createPrivateKey(pem);
    } catch (error) {
      errors.push(`私钥文件 ${id} 格式无效：${errorMessage(error)}`);
      continue;
    }
    if (privateKey.asymmetricKeyType !== "rsa") {
      errors.push(`私钥文件 ${id} 不是 RSA 密钥`);
      continue;
    }
    const derived = modulusFromPrivateKey(privateKey);
    const configuredModulus = moduli.get(normalizeKeyId(id));
    if (configuredModulus !== undefined && derived !== undefined && configuredModulus !== derived) {
      errors.push(`模数与私钥 ${id} 不匹配`);
      continue;
    }
    const modulusHex = configuredModulus ?? derived;
    if (modulusHex === undefined) {
      errors.push(`私钥 ${id} 无法导出模数`);
      continue;
    }
    pairs.push({ id, modulusHex, privateKey });
  }

  if (result.modulusCount > 0 && result.modulusCount !== result.privateKeyCount) {
    errors.push(`Modulus 数量 ${result.modulusCount} 与 PrivateKey 数量 ${result.privateKeyCount} 不一致`);
  }
  if (pairs.length === 0) return { ...result, pairs, error: errors[0] ?? "没有可用的 H5JY 密钥对" };
  return errors.length === 0 ? { ...result, pairs } : { ...result, pairs, error: errors.join("；") };
}
