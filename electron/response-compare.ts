import type { ResponseCompareResult, ResponseCompareSide, ResponseCompareTarget } from "../src/shared/contracts";
import { parseManualRequestParams } from "../src/shared/manual-request";
import { parseResponseCompareAddress } from "../src/shared/response-compare";
import { sendManualRequest, type ManualRequestDependencies } from "../src/core/request/manual-request";

export interface RunResponseComparisonOptions {
  aAddress: string;
  bAddress: string;
  paramsText: string;
  timeoutMs: number;
  dependencies?: ManualRequestDependencies;
}

async function sendToTarget(
  target: ResponseCompareTarget,
  paramsText: string,
  timeoutMs: number,
  dependencies: ManualRequestDependencies | undefined,
): Promise<ResponseCompareSide> {
  try {
    const result = await sendManualRequest({
      host: target.host,
      port: target.port,
      paramsText,
      timeoutMs,
      transport: target.transport,
    }, dependencies);
    return {
      ok: true,
      target,
      statusCode: result.statusCode,
      statusMessage: result.statusMessage,
      headers: result.headers ?? {},
      body: result.body,
      bodyBytes: Buffer.byteLength(result.body, "utf8"),
      durationMs: result.durationMs,
    };
  } catch (error) {
    return {
      ok: false,
      target,
      headers: {},
      body: "",
      bodyBytes: 0,
      error: error instanceof Error ? error.message : "请求失败",
    };
  }
}

export async function runResponseComparison(options: RunResponseComparisonOptions): Promise<ResponseCompareResult> {
  try {
    parseManualRequestParams(options.paramsText);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "请求参数格式无效" };
  }

  let aTarget: ResponseCompareTarget;
  let bTarget: ResponseCompareTarget;
  try {
    aTarget = parseResponseCompareAddress(options.aAddress);
  } catch (error) {
    return { ok: false, error: `A 发送地址无效：${error instanceof Error ? error.message : "地址格式无效"}` };
  }
  try {
    bTarget = parseResponseCompareAddress(options.bAddress);
  } catch (error) {
    return { ok: false, error: `B 发送地址无效：${error instanceof Error ? error.message : "地址格式无效"}` };
  }

  const started = Date.now();
  const [a, b] = await Promise.all([
    sendToTarget(aTarget, options.paramsText, options.timeoutMs, options.dependencies),
    sendToTarget(bTarget, options.paramsText, options.timeoutMs, options.dependencies),
  ]);
  return {
    ok: true,
    request: { method: "POST", path: "/reqxml", paramsText: options.paramsText },
    a,
    b,
    durationMs: Date.now() - started,
  };
}
