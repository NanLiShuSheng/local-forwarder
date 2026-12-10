import crypto from "node:crypto";
import { getParam } from "./params";
import { DEFAULT_PSWCODE_CONFIG, type PswCodeConfig } from "./pswcode-config";
import { renderCaptchaPng } from "./pswcode-image";
import { createPswCodeToken, validatePswCodeToken } from "./pswcode-token";

const DIGITS = "0123456789";
const ALPHANUMERIC = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function randomFrom(characters: string, length: number): string {
  let output = "";
  for (let index = 0; index < length; index += 1) output += characters[crypto.randomInt(characters.length)];
  return output;
}

function generateCode(config: PswCodeConfig): { answer: string; display: string } {
  if (config.codeType === 3) {
    let left = 10 + crypto.randomInt(90);
    let right = 10 + crypto.randomInt(90);
    const addition = crypto.randomInt(2) === 0;
    if (!addition && right > left) [left, right] = [right, left];
    const answer = addition ? left + right : left - right;
    return { answer: String(answer), display: `${left}${addition ? "+" : "-"}${right}=?` };
  }
  const code = randomFrom(config.codeType === 2 ? ALPHANUMERIC : DIGITS, config.codeLength);
  return { answer: code, display: code };
}

export class PswCodeService {
  private config: PswCodeConfig = DEFAULT_PSWCODE_CONFIG;

  public configure(config: PswCodeConfig): void {
    this.config = config;
  }

  public generateAction(): string {
    return this.config.generateAction;
  }

  public verifyAction(): string {
    return this.config.verifyAction;
  }

  public status(): { configured: boolean; codeType: number; codeLength: number; tokenTimeSeconds: number; debug: boolean; includeBase64Head: boolean; addLine: number; error?: string } {
    return {
      configured: this.config.error === undefined,
      codeType: this.config.codeType,
      codeLength: this.config.codeLength,
      tokenTimeSeconds: this.config.tokenTimeSeconds,
      debug: this.config.debug,
      includeBase64Head: this.config.includeBase64Head,
      addLine: this.config.addLine,
      ...(this.config.error === undefined ? {} : { error: this.config.error }),
    };
  }

  /** 41092：生成验证码图片和令牌。 */
  public generateResponse(): Record<string, unknown> {
    if (this.config.error !== undefined) return { ErrorNo: "-1", ErrorMessage: this.config.error };
    const { answer, display } = generateCode(this.config);
    const token = createPswCodeToken(answer, display);
    const image = renderCaptchaPng(display, this.config.addLine).toString("base64");
    const yybCode = this.config.includeBase64Head ? `data:image/png;base64,${image}` : image;
    return {
      ErrorNo: "0",
      YybCode: yybCode,
      CodeToken: token,
      CheckToken: token,
      ...(this.config.debug ? { CheckKEY: token } : {}),
    };
  }

  /** 41093：校验 CheckCode 与 CodeToken/CheckToken。 */
  public verifyResponse(params: Record<string, string>): Record<string, unknown> {
    if (this.config.error !== undefined) return { ErrorNo: "-1", ErrorMessage: this.config.error };
    const code = getParam(params, "CheckCode") ?? getParam(params, "Code") ?? "";
    const token = getParam(params, "CodeToken")
      ?? getParam(params, "CheckToken")
      ?? getParam(params, "CheckKEY")
      ?? getParam(params, "Token")
      ?? "";
    if (code.trim() === "") return { ErrorNo: "-1", ErrorMessage: "验证码不能为空" };
    if (token.trim() === "") return { ErrorNo: "-1", ErrorMessage: "验证码令牌不能为空" };
    const validation = validatePswCodeToken(token, code, this.config.tokenTimeSeconds);
    if (!validation.ok) return { ErrorNo: "-1", ErrorMessage: validation.error ?? "验证码错误" };
    return { ErrorNo: "0" };
  }
}
