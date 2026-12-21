export function parseManualRequestPort(text: string): number | undefined {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

export function parseManualRequestParams(text: string): Record<string, string> {
  const params: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith(";")) continue;
    const separator = trimmed.indexOf("=");
    if (separator <= 0) throw new Error(`第 ${index + 1} 行格式无效，请使用“键=值”格式`);
    const key = trimmed.slice(0, separator).trim();
    if (key === "") throw new Error(`第 ${index + 1} 行缺少参数名`);
    params[key] = trimmed.slice(separator + 1).trim();
  }
  return params;
}

/**
 * 按手动请求编辑器的“每行一个参数”格式输出。
 * HTTP 表单正文需要 URLSearchParams 的单行格式，TZT 请求解析则按行读取，两者不能混用。
 */
export function formatManualRequestParams(params: Record<string, string>): string {
  return Object.entries(params).map(([key, value]) => `${key}=${value}`).join("\n");
}

export function serializeManualRequestParams(params: Record<string, string>): string {
  return new URLSearchParams(Object.entries(params)).toString();
}
