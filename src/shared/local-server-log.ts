import type { LocalServerLogEntry, LogEntry } from "./contracts";

/**
 * 把本地服务器日志转换为活动页通用的日志结构。
 *
 * 本地服务器已经保存原始 requestParams/responseData，因此转换后可以直接复用
 * 活动页的表格、详情弹窗、JSON 可视化与快速 Mock，不需要额外解析。
 */
export function localServerLogToActivityEntry(entry: LocalServerLogEntry): LogEntry {
  return {
    timestamp: entry.timestamp,
    level: entry.level,
    message: entry.message,
    ...(entry.protocol === undefined ? {} : { protocol: entry.protocol }),
    ...(entry.statusCode === undefined ? {} : { statusCode: entry.statusCode }),
    ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
    ...(entry.protocol === "http" ? { requestType: "http" as const } : {}),
    ...(entry.requestPath === undefined ? {} : { requestPath: entry.requestPath }),
    ...(entry.requestParams === undefined ? {} : { requestParams: entry.requestParams }),
    ...(entry.responseData === undefined ? {} : { responseData: entry.responseData }),
    ...(entry.mockRuleId === undefined ? {} : { mockRuleId: entry.mockRuleId }),
    ...(entry.mockRuleName === undefined ? {} : { mockRuleName: entry.mockRuleName }),
  };
}
