import { IniDocument, readIniText } from "./ini";

export interface PswCodeConfig {
  generateAction: string;
  verifyAction: string;
  codeType: number;
  codeLength: number;
  addLine: number;
  includeBase64Head: boolean;
  debug: boolean;
  tokenTimeSeconds: number;
  error?: string;
}

export const DEFAULT_PSWCODE_CONFIG: PswCodeConfig = {
  generateAction: "41092",
  verifyAction: "41093",
  codeType: 1,
  codeLength: 4,
  addLine: 1,
  includeBase64Head: true,
  debug: false,
  tokenTimeSeconds: 300,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseInteger(value: string | undefined, fallback: number, minimum: number, maximum: number): number | undefined {
  if (value === undefined || value.trim() === "") return fallback;
  if (!/^\d+$/.test(value.trim())) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : undefined;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean | undefined {
  if (value === undefined || value.trim() === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "off") return false;
  return undefined;
}

/** 加载 PSWCode.ini；非法配置回退到默认值并在状态中给出错误。 */
export async function loadPswCodeConfig(iniPath: string): Promise<PswCodeConfig> {
  if (iniPath.trim() === "") return { ...DEFAULT_PSWCODE_CONFIG, error: "未配置 PSWCode.ini" };
  let text: string;
  try {
    text = await readIniText(iniPath);
  } catch (error) {
    return { ...DEFAULT_PSWCODE_CONFIG, error: `读取 PSWCode.ini 失败：${errorMessage(error)}` };
  }
  const ini = IniDocument.parse(text);
  const action = ini.get("system", "Action") ?? DEFAULT_PSWCODE_CONFIG.generateAction;
  if (!/^\d{1,12}$/.test(action)) return { ...DEFAULT_PSWCODE_CONFIG, error: "PSWCode.ini 的 Action 必须是数字" };
  const codeType = parseInteger(ini.get("system", "CodeType"), DEFAULT_PSWCODE_CONFIG.codeType, 1, 3);
  const codeLength = parseInteger(ini.get("system", "CodeLen"), DEFAULT_PSWCODE_CONFIG.codeLength, 1, 10);
  const addLine = parseInteger(ini.get("system", "AddLine"), DEFAULT_PSWCODE_CONFIG.addLine, 0, 20);
  const tokenTimeSeconds = parseInteger(ini.get("system", "TokenTime"), DEFAULT_PSWCODE_CONFIG.tokenTimeSeconds, 0, 86_400);
  const includeBase64Head = parseBoolean(ini.get("system", "IncludeBase64Head"), DEFAULT_PSWCODE_CONFIG.includeBase64Head);
  const debug = parseBoolean(ini.get("system", "Debug"), DEFAULT_PSWCODE_CONFIG.debug);
  const errors: string[] = [];
  if (codeType === undefined) errors.push("CodeType 必须是 1、2 或 3");
  if (codeLength === undefined) errors.push("CodeLen 必须是 1-10 的整数");
  if (addLine === undefined) errors.push("AddLine 必须是 0-20 的整数");
  if (tokenTimeSeconds === undefined) errors.push("TokenTime 必须是 0-86400 的整数");
  if (includeBase64Head === undefined) errors.push("IncludeBase64Head 必须是 0 或 1");
  if (debug === undefined) errors.push("Debug 必须是 0 或 1");
  const config: PswCodeConfig = {
    generateAction: action,
    verifyAction: String(Number(action) + 1),
    codeType: codeType ?? DEFAULT_PSWCODE_CONFIG.codeType,
    codeLength: codeLength ?? DEFAULT_PSWCODE_CONFIG.codeLength,
    addLine: addLine ?? DEFAULT_PSWCODE_CONFIG.addLine,
    includeBase64Head: includeBase64Head ?? DEFAULT_PSWCODE_CONFIG.includeBase64Head,
    debug: debug ?? DEFAULT_PSWCODE_CONFIG.debug,
    tokenTimeSeconds: tokenTimeSeconds ?? DEFAULT_PSWCODE_CONFIG.tokenTimeSeconds,
  };
  return errors.length === 0 ? config : { ...config, error: errors.join("；") };
}
