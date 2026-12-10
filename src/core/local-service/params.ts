import { H5JY_ENCRYPTED_FIELDS } from "./h5jy-config";

/** 大小写不敏感地读取请求参数。 */
export function getParam(params: Record<string, string>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(params)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return undefined;
}

/** 写入参数时保留已有键的原始大小写，避免改变上游协议字段。 */
export function setParam(params: Record<string, string>, name: string, value: string): void {
  const wanted = name.toLowerCase();
  for (const key of Object.keys(params)) {
    if (key.toLowerCase() === wanted) {
      params[key] = value;
      return;
    }
  }
  params[name] = value;
}

const SENSITIVE_PARAM_PATTERN = /(?:password|passwd|pwd|oldpassword|newpassword|otcpassword)/i;
const SENSITIVE_PARAM_NAMES = new Set(H5JY_ENCRYPTED_FIELDS.map((field) => field.toLowerCase()));

/** 测试结果脱敏密码字段与 H5JY 数字字段；验证码和令牌仍保留，便于联调。 */
export function maskSensitiveParams(params: Record<string, string>): Record<string, string> {
  const output: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(params)) {
    output[key] = SENSITIVE_PARAM_PATTERN.test(key) || SENSITIVE_PARAM_NAMES.has(key.toLowerCase()) ? "***" : value;
  }
  return output;
}
