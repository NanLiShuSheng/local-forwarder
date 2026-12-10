import crypto from "node:crypto";
import type { H5JyKeyPair, H5JyLoadedConfig } from "./h5jy-config";
import { H5JY_ENCRYPTED_FIELDS, normalizeKeyId } from "./h5jy-config";
import { normalizeHex } from "./ini";
import { getParam, setParam } from "./params";

export interface H5JyDecryptResult {
  params: Record<string, string>;
  decryptedFields: string[];
  error?: string;
}

const EMPTY_CONFIG: H5JyLoadedConfig = { pairs: [], modulusCount: 0, privateKeyCount: 0 };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 按 Modulus_id 选择密钥；兼容段名（01）和数组下标（0）两种旧客户端行为。 */
function selectPair(pairs: H5JyKeyPair[], identifier: string | undefined): H5JyKeyPair | undefined {
  if (identifier === undefined || identifier.trim() === "") return pairs.length === 1 ? pairs[0] : undefined;
  const normalized = normalizeKeyId(identifier);
  const byId = pairs.find((pair) => normalizeKeyId(pair.id) === normalized);
  if (byId !== undefined) return byId;
  if (/^\d+$/.test(identifier)) {
    const index = Number(identifier);
    if (Number.isInteger(index) && index >= 0 && index < pairs.length) return pairs[index];
  }
  return undefined;
}

function decryptHex(pair: H5JyKeyPair, value: string): string {
  const hex = normalizeHex(value);
  if (hex === undefined) throw new Error("密文不是合法的十六进制字符串");
  const decrypted = crypto.privateDecrypt(
    { key: pair.privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(hex, "hex"),
  );
  return decrypted.toString("utf8");
}

export class H5JyService {
  private config: H5JyLoadedConfig = EMPTY_CONFIG;

  public configure(config: H5JyLoadedConfig): void {
    this.config = config;
  }

  public status(): { configured: boolean; modulusCount: number; privateKeyCount: number; error?: string } {
    return {
      configured: this.config.pairs.length > 0 && this.config.error === undefined,
      modulusCount: this.config.modulusCount,
      privateKeyCount: this.config.privateKeyCount,
      ...(this.config.error === undefined ? {} : { error: this.config.error }),
    };
  }

  /** 40141：随机选择一组密钥，返回模数和标识。 */
  public generateModulusResponse(): Record<string, unknown> {
    if (this.config.pairs.length === 0) {
      return { ErrorNo: "-1", ErrorMessage: this.config.error ?? "H5JY 未配置" };
    }
    const pair = this.config.pairs[crypto.randomInt(this.config.pairs.length)]!;
    return { ErrorNo: "0", Modulus: pair.modulusHex, Modulus_id: pair.id };
  }

  /**
   * 解密请求中的密码字段。
   * 任一字段失败都返回错误，调用方必须停止转发，不能把密文原样发给上游。
   */
  public decryptParams(input: Record<string, string>): H5JyDecryptResult {
    const params = { ...input };
    const fields: Array<{ key: string; value: string }> = [];
    for (const [key, value] of Object.entries(params)) {
      if (value.trim() === "") continue;
      if ((H5JY_ENCRYPTED_FIELDS as readonly string[]).includes(key.toLowerCase())) fields.push({ key, value });
    }
    if (fields.length === 0) return { params, decryptedFields: [] };
    if (this.config.pairs.length === 0) {
      return { params, decryptedFields: [], error: this.config.error ?? "H5JY 未配置" };
    }

    const identifier = getParam(params, "Modulus_id");
    const selected = selectPair(this.config.pairs, identifier);
    const candidates = selected === undefined ? this.config.pairs : [selected];
    if (selected === undefined && identifier !== undefined && identifier.trim() !== "") {
      return { params, decryptedFields: [], error: `找不到 Modulus_id=${identifier} 对应的私钥` };
    }

    let lastError: string | undefined;
    for (const pair of candidates) {
      const decrypted: Array<{ key: string; value: string }> = [];
      try {
        for (const field of fields) decrypted.push({ key: field.key, value: decryptHex(pair, field.value) });
      } catch (error) {
        lastError = errorMessage(error);
        continue;
      }
      for (const field of decrypted) params[field.key] = field.value;
      return { params, decryptedFields: decrypted.map((field) => field.key) };
    }
    return { params, decryptedFields: [], error: `RSA 解密失败：${lastError ?? "没有可用私钥"}` };
  }

  /** 40143：解密成功后把动作改为 44050，继续走正常转发。 */
  public handleCheckPassword(params: Record<string, string>): { params: Record<string, string>; decryptedFields: string[]; error?: string } {
    const decrypted = this.decryptParams(params);
    if (decrypted.error !== undefined) return decrypted;
    setParam(decrypted.params, "Action", "44050");
    return decrypted;
  }
}
